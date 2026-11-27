import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openDatabase } from '../src/infra/store/db.js';
import { TaskStore } from '../src/infra/store/taskStore.js';
import { EventLog } from '../src/infra/store/eventLog.js';
import { ToolCache } from '../src/infra/store/toolCache.js';
import { FsWorkspace } from '../src/infra/workspace/fsWorkspace.js';
import { ToolRegistry } from '../src/infra/tools/registry.js';
import { createBuiltinTools } from '../src/infra/tools/builtinTools.js';
import { DigitalEmployeeEngine, SimulatedCrashError } from '../src/infra/runtime/engine.js';
import { renderTraceMarkdown } from '../src/infra/observability/traceRenderer.js';
import { researcherEmployee } from '../src/employees/researcher/spec.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient, ToolDefinition } from '../src/infra/types.js';

function scriptedLlm(turns: Array<Omit<LlmChatResponse, 'latencyMs' | 'model'>>): LlmClient {
  let idx = 0;
  return {
    model: 'deepseek-flash-mock',
    async chat(_req: LlmChatRequest): Promise<LlmChatResponse> {
      const next = turns[idx++];
      if (!next) {
        throw new Error(`Scripted LLM exhausted at call ${idx}`);
      }
      return { ...next, latencyMs: 12, model: 'deepseek-flash-mock' };
    },
  };
}

describe('Long-running durability: crash, checkpoint resume, tool cache & deliverable verification', () => {
  it('survives a mid-run crash, reuses cached tool results on resume, enforces citation gate, and renders trace', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rde-resume-'));
    const db = openDatabase(path.join(tmpDir, 'runtime.db'));
    const taskStore = new TaskStore(db);
    const eventLog = new EventLog(db);
    const toolCache = new ToolCache(db);

    let searchExecutions = 0;
    const mockSearch: ToolDefinition<{ query: string }> = {
      name: 'web_search',
      description: 'Mock search',
      inputSchema: z.object({ query: z.string() }),
      jsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      timeoutMs: 5000,
      cacheable: true,
      async execute(input) {
        searchExecutions++;
        return {
          ok: true,
          data: {
            query: input.query,
            hits: [
              { title: 'Claude Code Docs', url: 'https://docs.anthropic.com/claude-code', snippet: 'Agent loop' },
              { title: 'OpenCode Repo', url: 'https://github.com/opencode-ai/opencode', snippet: 'Go/TS coding agent' },
            ],
          },
        };
      },
    };

    const mockFetch: ToolDefinition<{ url: string }> = {
      name: 'fetch_document',
      description: 'Mock fetch',
      inputSchema: z.object({ url: z.string().url() }),
      jsonSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      timeoutMs: 5000,
      cacheable: true,
      async execute(input, ctx) {
        const saved = await ctx.workspace.saveSourceDocument({
          url: input.url,
          title: `Doc for ${input.url}`,
          provider: 'local-readability',
          markdown: `# Architecture of ${input.url}\n\nDetailed notes on planning, tool calling, and context compaction.`,
        });
        return { ok: true, artifactPath: saved.path, data: saved };
      },
    };

    const registry = new ToolRegistry();
    for (const tool of createBuiltinTools()) {
      registry.register(tool);
    }
    // Override external network tools with deterministic mocks
    registry.register(mockSearch).register(mockFetch);

    // Run 1: executes 2 steps (search + fetch two sources), then simulates abrupt crash!
    const run1Engine = new DigitalEmployeeEngine({
      taskStore,
      eventLog,
      toolCache,
      toolRegistry: registry,
      llm: scriptedLlm([
        {
          content: 'Planning and searching primary sources.',
          toolCalls: [
            { id: 'c1', name: 'write_artifact', argumentsJson: JSON.stringify({ path: 'plan.md', content: '# Research Plan\nCompare Claude Code vs OpenCode.' }) },
            { id: 'c2', name: 'web_search', argumentsJson: JSON.stringify({ query: 'coding agent architecture' }) },
          ],
          finishReason: 'tool_calls',
          usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 120 },
        },
        {
          content: 'Fetching both authoritative documents.',
          toolCalls: [
            { id: 'c3', name: 'fetch_document', argumentsJson: JSON.stringify({ url: 'https://docs.anthropic.com/claude-code' }) },
            { id: 'c4', name: 'fetch_document', argumentsJson: JSON.stringify({ url: 'https://github.com/opencode-ai/opencode' }) },
          ],
          finishReason: 'tool_calls',
          usage: { inputTokens: 1500, cachedInputTokens: 900, outputTokens: 100 },
        },
      ]),
      createWorkspace: id => new FsWorkspace(path.join(tmpDir, 'workspaces'), id),
    });

    await expect(
      run1Engine.startTask(researcherEmployee, '调研主流 Coding Agent 架构差异', {
        taskId: 'task_test_001',
        faults: { crashAfterStep: 2 },
      })
    ).rejects.toBeInstanceOf(SimulatedCrashError);

    expect(taskStore.getTask('task_test_001')?.status).toBe('interrupted');
    expect(taskStore.getTask('task_test_001')?.currentStep).toBe(2);
    expect(searchExecutions).toBe(1);

    // Run 2: resume from step 2 -> repeats same search (hits cache!), tries submitting short uncited report (rejected), then writes valid report & finishes!
    const validReport = [
      '# 主流 Coding Agent 技术架构调研报告',
      '',
      '## 1. 概述',
      '本报告基于实际抓取的一手资料 [src_001] 与 [src_002]，对比主流 Coding Agent 在任务规划、工具使用与上下文管理上的设计差异。',
      '',
      '## 2. 核心维度对比',
      '在任务规划上，Claude Code 采用单主循环加子代理委派与动态清单 [src_001]；OpenCode 采用可扩展的会话与多 Provider 适配层 [src_002]。' +
        '在工具执行层面，两者均强调结构化工具调用、沙箱隔离与大输出截断落盘。在上下文管理方面，核心机制包括系统提示词静态化以复用前缀缓存、以及基于压缩边界的长历史摘要裁剪。',
      '',
      '## 3. 架构权衡与实践启示',
      '结合真实生产场景，长时运行 Coding Agent 的核心瓶颈并非单步推理能力，而是上下文膨胀控制、外部故障容错以及断点续跑能力。' +
        '通过将原始文档落盘为工作区制品并只回传摘要与引用路径，可显著降低 Token 消耗并保障每一条结论均具备可核查的一手出处。' +
        '此外，将系统提示词（身份定义与工具契约）保持跨轮静态不变，而将动态运行状态、恢复提示与阶段摘要下沉至用户侧消息，可以有效维持上游 LLM 的前缀缓存命中率，显著降低长对话首字延迟（TTFT）与重复输入费用。' +
        '在多岗位扩展层面，底座只负责持久化状态机、租约并发控制、工具执行超时隔离、指数退避重试与全链路事件日志；具体岗位仅通过声明式配置与交付物校验规则接入，避免业务与基础设施双向耦合。' +
        '面向半年以上的持续运营，还应基于历史成功与失败轨迹构建离线评测集与自动归因管线，将高频失效模式转化为回归门禁，并把高信噪比调研路径沉淀为可复用技能库。',
      '',
      '## 4. 关键差异对比摘要',
      '- **任务规划**：Claude Code 偏向轻量自主主循环配合动态清单与子代理委派 [src_001]；OpenCode 侧重模块化会话编排与多模型 Provider 抽象 [src_002]。',
      '- **工具使用**：两者均通过结构化 Schema 校验工具入参，对长输出进行截断或落盘引用，并通过超时与错误对象防止单次工具故障拖垮整个会话。',
      '- **上下文管理**：通过压缩边界（Compaction）对早期探索过程做阶段性摘要，同时保留工作区关键文件引用，确保长任务在有限窗口内持续收敛。',
      '',
      '## 5. 参考来源',
      '- [src_001] Claude Code Docs — https://docs.anthropic.com/claude-code',
      '- [src_002] OpenCode Repo — https://github.com/opencode-ai/opencode',
    ].join('\n');

    const run2Engine = new DigitalEmployeeEngine({
      taskStore,
      eventLog,
      toolCache,
      toolRegistry: registry,
      llm: scriptedLlm([
        {
          content: 'Re-checking search and drafting initial short report.',
          toolCalls: [
            { id: 'c5', name: 'web_search', argumentsJson: JSON.stringify({ query: 'coding agent architecture' }) },
            { id: 'c6', name: 'write_artifact', argumentsJson: JSON.stringify({ path: 'report.md', content: '# Too short\nNo citations.' }) },
            { id: 'c7', name: 'finish_task', argumentsJson: JSON.stringify({ report_path: 'report.md', summary: 'Initial draft summary.' }) },
          ],
          finishReason: 'tool_calls',
          usage: { inputTokens: 1800, cachedInputTokens: 1200, outputTokens: 140 },
        },
        {
          content: 'Fixing report with complete analysis and citations.',
          toolCalls: [
            { id: 'c8', name: 'write_artifact', argumentsJson: JSON.stringify({ path: 'report.md', content: validReport }) },
            { id: 'c9', name: 'finish_task', argumentsJson: JSON.stringify({ report_path: 'report.md', summary: 'Completed grounded Coding Agent architecture report.' }) },
          ],
          finishReason: 'tool_calls',
          usage: { inputTokens: 2100, cachedInputTokens: 1500, outputTokens: 280 },
        },
      ]),
      createWorkspace: id => new FsWorkspace(path.join(tmpDir, 'workspaces'), id),
    });

    const outcome = await run2Engine.resumeTask(researcherEmployee, 'task_test_001');
    expect(outcome.task.status).toBe('completed');
    expect(outcome.task.currentStep).toBe(4);
    expect(outcome.task.finalReportPath).toBe('report.md');
    // Search was NOT executed a second time — served directly from SQLite tool_cache!
    expect(searchExecutions).toBe(1);

    const events = eventLog.list('task_test_001');
    expect(events.some(e => e.kind === 'task.interrupted')).toBe(true);
    expect(events.some(e => e.kind === 'task.resumed')).toBe(true);
    expect(events.some(e => e.kind === 'tool.cache_hit')).toBe(true);
    expect(events.some(e => e.kind === 'deliverable.rejected')).toBe(true);
    expect(events.some(e => e.kind === 'task.completed')).toBe(true);

    const ws = new FsWorkspace(path.join(tmpDir, 'workspaces'), 'task_test_001');
    const traceMd = renderTraceMarkdown(outcome.task, events, await ws.listFiles());
    expect(traceMd).toContain('Prefix Cache Hit Rate');
    expect(traceMd).toContain('sources/src_001.md');
    expect(traceMd).toContain('deliverable.rejected');

    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
