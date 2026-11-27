import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { EventLog } from '../store/eventLog.js';
import type { TaskStore } from '../store/taskStore.js';
import type { ToolCache } from '../store/toolCache.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { FsWorkspace } from '../workspace/fsWorkspace.js';
import type {
  BudgetConfig,
  EmployeeSpec,
  FaultConfig,
  LlmClient,
  LlmMessage,
  TaskRecord,
} from '../types.js';
import { buildInitialMessages, buildResumeNotice } from './promptBuilder.js';
import { compactMessagesIfNeeded } from './compactor.js';

export class SimulatedCrashError extends Error {
  constructor(readonly step: number) {
    super(`Simulated process crash after completing step ${step}`);
    this.name = 'SimulatedCrashError';
  }
}

export interface EngineDeps {
  taskStore: TaskStore;
  eventLog: EventLog;
  toolCache: ToolCache;
  toolRegistry: ToolRegistry;
  llm: LlmClient;
  createWorkspace: (taskId: string) => FsWorkspace;
  onLog?: (line: string) => void;
}

export interface RunOptions {
  taskId?: string;
  budgetOverride?: Partial<BudgetConfig>;
  faults?: FaultConfig;
  signal?: AbortSignal;
}

export interface RunOutcome {
  task: TaskRecord;
  summary?: string;
}

function makeLeaseOwner(): string {
  return `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export class DigitalEmployeeEngine {
  constructor(private readonly deps: EngineDeps) {}

  async startTask(spec: EmployeeSpec, goal: string, options: RunOptions = {}): Promise<RunOutcome> {
    const taskId =
      options.taskId ??
      `task_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}_${randomUUID().slice(0, 6)}`;
    this.deps.taskStore.createTask({ id: taskId, employeeId: spec.id, goal });
    const workspace = this.deps.createWorkspace(taskId);
    await workspace.ensureInitialized();

    const initialMessages = buildInitialMessages(spec, goal);
    this.deps.taskStore.saveCheckpoint({
      taskId,
      step: 0,
      messages: initialMessages,
      planSnapshot: null,
    });
    this.deps.eventLog.record({
      taskId,
      step: 0,
      kind: 'task.started',
      payload: { employeeId: spec.id, model: this.deps.llm.model, goal },
    });

    return this.executeLoop(spec, taskId, false, options);
  }

  async resumeTask(spec: EmployeeSpec, taskId: string, options: RunOptions = {}): Promise<RunOutcome> {
    const task = this.deps.taskStore.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (task.status === 'completed') {
      return { task, summary: `Task ${taskId} is already completed (${task.finalReportPath}).` };
    }
    if (task.employeeId !== spec.id) {
      throw new Error(`Task ${taskId} belongs to employee '${task.employeeId}', not '${spec.id}'.`);
    }
    return this.executeLoop(spec, taskId, true, options);
  }

  private async executeLoop(
    spec: EmployeeSpec,
    taskId: string,
    isResume: boolean,
    options: RunOptions
  ): Promise<RunOutcome> {
    const owner = makeLeaseOwner();
    const acquired = this.deps.taskStore.acquireLease(taskId, owner);
    if (!acquired) {
      throw new Error(
        `Cannot acquire lease for task ${taskId}: another active worker currently holds it.`
      );
    }

    const log = this.deps.onLog ?? (() => {});
    const budget: BudgetConfig = { ...spec.defaultBudget, ...options.budgetOverride };
    const faults: FaultConfig = options.faults ?? {};
    const workspace = this.deps.createWorkspace(taskId);
    await workspace.ensureInitialized();

    const checkpoint = this.deps.taskStore.getLatestCheckpoint(taskId);
    if (!checkpoint) {
      this.deps.taskStore.releaseLease(taskId, owner, 'failed', {
        failureReason: 'Missing checkpoint state',
      });
      throw new Error(`No checkpoint found for task ${taskId}`);
    }

    let messages: LlmMessage[] = [...checkpoint.messages];
    let step = checkpoint.step;
    const runStartedAt = Date.now();
    const recentCallSignatures: string[] = [];
    let wrapUpNudgeSent = false;
    const toolSchemas = this.deps.toolRegistry.toLlmToolSchemas(spec.allowedTools);

    if (isResume) {
      const remainingSteps = Math.max(1, budget.maxSteps - step);
      messages.push(await buildResumeNotice(workspace, step, remainingSteps));
      this.deps.eventLog.record({
        taskId,
        step,
        kind: 'task.resumed',
        payload: { resumedFromStep: step, remainingSteps, leaseOwner: owner },
      });
      log(`[resume] Task ${taskId} resumed from checkpoint step ${step}`);
    } else {
      log(`[start] Task ${taskId} started (employee=${spec.id}, model=${this.deps.llm.model})`);
    }

    try {
      while (true) {
        if (options.signal?.aborted) {
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'task.interrupted',
            payload: { reason: 'signal_aborted' },
          });
          this.deps.taskStore.releaseLease(taskId, owner, 'interrupted', {
            failureReason: 'Interrupted by signal (safe to resume)',
          });
          return { task: this.deps.taskStore.getTask(taskId)! };
        }

        const currentTask = this.deps.taskStore.getTask(taskId)!;
        const totalTokens = currentTask.totalInputTokens + currentTask.totalOutputTokens;

        if (step >= budget.maxSteps) {
          const reason = `Exceeded maxSteps budget (${budget.maxSteps})`;
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'guardrail.triggered',
            payload: { reason },
          });
          this.deps.eventLog.record({ taskId, step, kind: 'task.failed', payload: { reason } });
          this.deps.taskStore.releaseLease(taskId, owner, 'failed', { failureReason: reason });
          return { task: this.deps.taskStore.getTask(taskId)! };
        }

        if (totalTokens >= budget.maxTotalTokens) {
          const reason = `Exceeded maxTotalTokens budget (${totalTokens} >= ${budget.maxTotalTokens})`;
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'guardrail.triggered',
            payload: { reason },
          });
          this.deps.eventLog.record({ taskId, step, kind: 'task.failed', payload: { reason } });
          this.deps.taskStore.releaseLease(taskId, owner, 'failed', { failureReason: reason });
          return { task: this.deps.taskStore.getTask(taskId)! };
        }

        if (Date.now() - runStartedAt >= budget.maxWallTimeMs) {
          const reason = `Exceeded maxWallTimeMs budget (${budget.maxWallTimeMs}ms)`;
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'guardrail.triggered',
            payload: { reason },
          });
          this.deps.eventLog.record({ taskId, step, kind: 'task.failed', payload: { reason } });
          this.deps.taskStore.releaseLease(taskId, owner, 'failed', { failureReason: reason });
          return { task: this.deps.taskStore.getTask(taskId)! };
        }

        this.deps.taskStore.renewLease(taskId, owner);

        // Soft budget wrap-up nudge (once) so autonomous employees converge cleanly before hitting hard limits.
        const remainingSteps = budget.maxSteps - step;
        const tokenRatio = totalTokens / budget.maxTotalTokens;
        if (!wrapUpNudgeSent && (remainingSteps <= 6 || tokenRatio >= 0.72)) {
          wrapUpNudgeSent = true;
          const files = await workspace.listFiles();
          const sourceCount = files.filter(f => f.path.startsWith('sources/')).length;
          messages.push({
            role: 'user',
            content: [
              `[RUNTIME BUDGET NOTICE: Step ${step}/${budget.maxSteps}, tokens ${totalTokens}/${budget.maxTotalTokens} (${Math.round(tokenRatio * 100)}%).]`,
              `You have already archived ${sourceCount} source files in the workspace. Stop broad exploration now, synthesize your findings into \`report.md\` with inline \`[src_XXX]\` citations and References, and call \`finish_task\`.`,
            ].join('\n'),
          });
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'guardrail.triggered',
            payload: { reason: 'soft_budget_wrap_up', step, remainingSteps, totalTokens, sourceCount },
          });
          log(`[step ${step}] Soft budget wrap-up notice injected (${Math.round(tokenRatio * 100)}% tokens, ${remainingSteps} steps left)`);
        }

        // Context compaction check before calling LLM
        const compactRes = await compactMessagesIfNeeded({
          messages,
          thresholdTokens: budget.compactAtContextTokens,
          llm: this.deps.llm,
          workspace,
          signal: options.signal,
        });
        if (compactRes.compacted) {
          messages = compactRes.messages;
          this.deps.taskStore.incrementCompaction(taskId);
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'context.compact',
            payload: {
              tokensBefore: compactRes.tokensBefore,
              tokensAfter: compactRes.tokensAfter,
              droppedMessages: compactRes.droppedMessages,
            },
          });
          log(
            `[step ${step}] Compacted context: ${compactRes.tokensBefore} -> ${compactRes.tokensAfter} est. tokens`
          );
        }

        const nextStep = step + 1;
        log(`[step ${nextStep}/${budget.maxSteps}] Calling ${this.deps.llm.model}...`);

        const llmResponse = await this.deps.llm.chat({
          messages,
          tools: toolSchemas,
          signal: options.signal,
        });

        this.deps.taskStore.addUsage(taskId, llmResponse.usage);
        this.deps.eventLog.record({
          taskId,
          step: nextStep,
          kind: 'llm.call',
          durationMs: llmResponse.latencyMs,
          payload: {
            model: llmResponse.model,
            finishReason: llmResponse.finishReason,
            toolCallCount: llmResponse.toolCalls.length,
            toolNames: llmResponse.toolCalls.map(t => t.name),
            inputTokens: llmResponse.usage.inputTokens,
            cachedInputTokens: llmResponse.usage.cachedInputTokens,
            outputTokens: llmResponse.usage.outputTokens,
            contentPreview: llmResponse.content ? llmResponse.content.slice(0, 200) : null,
          },
        });

        messages.push({
          role: 'assistant',
          content: llmResponse.content,
          ...(llmResponse.toolCalls.length > 0 ? { toolCalls: llmResponse.toolCalls } : {}),
        });

        // Case 1: Model emitted no tool calls — nudge it to finish via finish_task or continue working.
        if (llmResponse.toolCalls.length === 0) {
          const hasReport = await workspace.exists('report.md');
          messages.push({
            role: 'user',
            content: hasReport
              ? 'You already wrote `report.md`. If it is complete and well-cited, call `finish_task(report_path="report.md", summary=...)` now; otherwise continue refining it.'
              : 'Do not stop with a plain chat reply. Continue calling tools to research, write `report.md`, and then invoke `finish_task`.',
          });
          step = nextStep;
          this.deps.taskStore.saveCheckpoint({ taskId, step, messages });
          continue;
        }

        // Case 2: Execute requested tool calls sequentially and collect structured results.
        let finishedReportPath: string | null = null;
        let finishSummary: string | undefined;

        for (const call of llmResponse.toolCalls) {
          log(`  -> tool ${call.name}(${call.argumentsJson.slice(0, 120)})`);
          const signature = `${call.name}:${call.argumentsJson}`;
          recentCallSignatures.push(signature);
          if (recentCallSignatures.length > 6) recentCallSignatures.shift();

          const result = await this.deps.toolRegistry.invoke({
            toolName: call.name,
            rawArgsJson: call.argumentsJson,
            allowedNames: spec.allowedTools,
            ctx: {
              taskId,
              step: nextStep,
              workspace,
              faults,
            },
            parentSignal: options.signal,
            cache: this.deps.toolCache,
            eventLog: this.deps.eventLog,
          });

          // If employee invoked finish_task and the file exists, run role-specific deliverable verification.
          if (call.name === 'finish_task' && result.ok && result.artifactPath) {
            const verification = spec.verifyDeliverable
              ? await spec.verifyDeliverable({
                  taskId,
                  goal: currentTask.goal,
                  reportPath: result.artifactPath,
                  workspace,
                })
              : { ok: true, issues: [] };

            if (!verification.ok) {
              this.deps.eventLog.record({
                taskId,
                step: nextStep,
                kind: 'deliverable.rejected',
                payload: { reportPath: result.artifactPath, issues: verification.issues },
              });
              log(`  !! deliverable rejected: ${verification.issues.join('; ')}`);
              messages.push({
                role: 'tool',
                toolCallId: call.id,
                name: call.name,
                content: JSON.stringify({
                  ok: false,
                  errorType: 'validation',
                  errorMessage: 'Deliverable failed quality verification before completion.',
                  issues: verification.issues,
                  hint: 'Fix the listed issues in report.md via write_artifact, then call finish_task again.',
                }),
              });
              continue;
            }

            finishedReportPath = result.artifactPath;
            finishSummary =
              typeof (result.data as { summary?: unknown })?.summary === 'string'
                ? (result.data as { summary: string }).summary
                : undefined;
          }

          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify(result),
          });
        }

        // Loop / spin detection: 3 identical tool calls in recent window -> nudge model out of spin
        const lastSig = recentCallSignatures[recentCallSignatures.length - 1];
        if (lastSig && recentCallSignatures.filter(s => s === lastSig).length >= 3) {
          this.deps.eventLog.record({
            taskId,
            step: nextStep,
            kind: 'guardrail.triggered',
            payload: { reason: 'repeated_identical_tool_call', signature: lastSig.slice(0, 160) },
          });
          messages.push({
            role: 'user',
            content:
              '[RUNTIME GUARDRAIL] You repeated the exact same tool call multiple times. Change your strategy, query different terms, read existing workspace notes, or synthesize the report with the evidence you already collected.',
          });
        }

        // Persist checkpoint atomically after completing the full step (assistant + all tool responses)
        step = nextStep;
        const planSnapshot = (await workspace.exists('plan.md'))
          ? (await workspace.readText('plan.md')).slice(0, 2000)
          : null;
        this.deps.taskStore.saveCheckpoint({
          taskId,
          step,
          messages,
          planSnapshot,
        });

        if (finishedReportPath) {
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'task.completed',
            payload: { reportPath: finishedReportPath, summary: finishSummary },
          });
          this.deps.taskStore.releaseLease(taskId, owner, 'completed', {
            finalReportPath: finishedReportPath,
          });
          log(`[done] Task ${taskId} completed -> ${finishedReportPath}`);
          return {
            task: this.deps.taskStore.getTask(taskId)!,
            summary: finishSummary,
          };
        }

        // Fault injection: simulate abrupt process crash AFTER checkpoint commit to prove durable resume
        if (faults.crashAfterStep !== undefined && step >= faults.crashAfterStep) {
          this.deps.eventLog.record({
            taskId,
            step,
            kind: 'task.interrupted',
            payload: { reason: 'simulated_crash_after_step', step },
          });
          // Release as 'interrupted' (or even if left with expired lease, resume works seamlessly)
          this.deps.taskStore.releaseLease(taskId, owner, 'interrupted', {
            failureReason: `Simulated crash after step ${step}`,
          });
          throw new SimulatedCrashError(step);
        }
      }
    } catch (err) {
      if (err instanceof SimulatedCrashError) {
        throw err;
      }
      if (options.signal?.aborted) {
        this.deps.eventLog.record({
          taskId,
          step,
          kind: 'task.interrupted',
          payload: { reason: 'signal_aborted_in_flight' },
        });
        this.deps.taskStore.releaseLease(taskId, owner, 'interrupted', {
          failureReason: 'Interrupted by signal (safe to resume)',
        });
        return { task: this.deps.taskStore.getTask(taskId)! };
      }

      const reason = err instanceof Error ? err.message : String(err);
      this.deps.eventLog.record({
        taskId,
        step,
        kind: 'llm.error',
        payload: { reason },
      });
      this.deps.eventLog.record({
        taskId,
        step,
        kind: 'task.failed',
        payload: { reason },
      });
      this.deps.taskStore.releaseLease(taskId, owner, 'failed', { failureReason: reason });
      throw err;
    }
  }
}
