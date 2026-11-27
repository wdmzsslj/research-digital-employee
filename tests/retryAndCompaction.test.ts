import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LlmGatewayError, RetryingLlmClient } from '../src/infra/llm/deepseekClient.js';
import { compactMessagesIfNeeded, findSafeTailStart } from '../src/infra/runtime/compactor.js';
import { FsWorkspace } from '../src/infra/workspace/fsWorkspace.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient, LlmMessage } from '../src/infra/types.js';

describe('LLM retry classification & context compaction', () => {
  it('retries transient HTTP 503 with exponential backoff and succeeds', async () => {
    let attempts = 0;
    const retries: number[] = [];
    const flakyInner: LlmClient = {
      model: 'deepseek-flash',
      async chat(_req: LlmChatRequest): Promise<LlmChatResponse> {
        attempts++;
        if (attempts < 3) {
          throw new LlmGatewayError('Upstream 503', true, 503);
        }
        return {
          content: 'ok',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 },
          latencyMs: 5,
          model: 'deepseek-flash',
        };
      },
    };

    const client = new RetryingLlmClient(flakyInner, {
      maxAttempts: 4,
      baseBackoffMs: 10,
      capBackoffMs: 100,
      sleep: async () => {},
      onRetry: ev => retries.push(ev.attempt),
    });

    const res = await client.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    expect(res.content).toBe('ok');
    expect(attempts).toBe(3);
    expect(retries).toEqual([1, 2]);
  });

  it('fails fast on non-retryable HTTP 401 without wasting retries', async () => {
    let attempts = 0;
    const authFailInner: LlmClient = {
      model: 'deepseek-flash',
      async chat(): Promise<LlmChatResponse> {
        attempts++;
        throw new LlmGatewayError('Invalid API key', false, 401);
      },
    };

    const client = new RetryingLlmClient(authFailInner, {
      maxAttempts: 4,
      sleep: async () => {},
    });

    await expect(
      client.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
    ).rejects.toThrow('Invalid API key');
    expect(attempts).toBe(1);
  });

  it('compacts long histories without breaking assistant->tool pairing or mutating static system prompt', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rde-compact-'));
    const ws = new FsWorkspace(tmpDir, 'task_compact');
    await ws.ensureInitialized();
    await ws.writeFile('sources/src_001.md', '# Source 1\nArchitecture notes');

    const messages: LlmMessage[] = [
      { role: 'system', content: 'STATIC SYSTEM PROMPT' },
      { role: 'user', content: 'ORIGINAL TASK GOAL' },
    ];
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: 'assistant',
        content: `Thinking step ${i}: ${'x'.repeat(400)}`,
        toolCalls: [{ id: `tc_${i}`, name: 'web_search', argumentsJson: `{"query":"q${i}"}` }],
      });
      messages.push({
        role: 'tool',
        toolCallId: `tc_${i}`,
        name: 'web_search',
        content: `Result ${i}: ${'y'.repeat(800)}`,
      });
    }

    const tailStart = findSafeTailStart(messages, 5);
    // Tail must never start with an orphaned 'tool' message
    expect(messages[tailStart].role).not.toBe('tool');

    const mockSummarizer: LlmClient = {
      model: 'deepseek-flash',
      async chat(): Promise<LlmChatResponse> {
        return {
          content: '- Checked q0..q3\n- Evidence stored in sources/src_001.md',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 30 },
          latencyMs: 5,
          model: 'deepseek-flash',
        };
      },
    };

    const outcome = await compactMessagesIfNeeded({
      messages,
      thresholdTokens: 500,
      llm: mockSummarizer,
      workspace: ws,
    });

    expect(outcome.compacted).toBe(true);
    expect(outcome.tokensAfter).toBeLessThan(outcome.tokensBefore);
    // Prefix remains byte-identical for upstream prefix cache
    expect(outcome.messages[0]).toEqual({ role: 'system', content: 'STATIC SYSTEM PROMPT' });
    expect(outcome.messages[1]).toEqual({ role: 'user', content: 'ORIGINAL TASK GOAL' });
    // Summary preserves artifact pointer
    expect(outcome.messages[2].role).toBe('user');
    expect(outcome.messages[2].content).toContain('sources/src_001.md');
    // No orphaned tool message immediately after summary
    expect(outcome.messages[3].role).not.toBe('tool');

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
