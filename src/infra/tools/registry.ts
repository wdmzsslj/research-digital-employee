import type { EventLog } from '../store/eventLog.js';
import type { ToolCache } from '../store/toolCache.js';
import type {
  LlmToolSchema,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<any>>();

  register<TInput>(tool: ToolDefinition<TInput>): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): ToolDefinition<any> | undefined {
    return this.tools.get(name);
  }

  toLlmToolSchemas(allowedNames: readonly string[]): LlmToolSchema[] {
    return allowedNames
      .map(name => this.tools.get(name))
      .filter((t): t is ToolDefinition<any> => Boolean(t))
      .map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.jsonSchema,
      }));
  }

  async invoke(options: {
    toolName: string;
    rawArgsJson: string;
    allowedNames: readonly string[];
    ctx: Omit<ToolContext, 'signal'>;
    parentSignal?: AbortSignal;
    cache: ToolCache;
    eventLog: EventLog;
  }): Promise<ToolResult> {
    const { toolName, rawArgsJson, allowedNames, ctx, parentSignal, cache, eventLog } = options;

    if (!allowedNames.includes(toolName)) {
      const result: ToolResult = {
        ok: false,
        errorType: 'validation',
        errorMessage: `Tool '${toolName}' is not permitted for this employee.`,
      };
      eventLog.record({
        taskId: ctx.taskId,
        step: ctx.step,
        kind: 'tool.error',
        payload: { toolName, errorType: result.errorType, errorMessage: result.errorMessage },
      });
      return result;
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      return {
        ok: false,
        errorType: 'not_found',
        errorMessage: `Unknown tool: ${toolName}`,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = rawArgsJson.trim() ? JSON.parse(rawArgsJson) : {};
    } catch {
      const result: ToolResult = {
        ok: false,
        errorType: 'validation',
        errorMessage: `Invalid JSON arguments for tool '${toolName}'.`,
        hint: 'Provide valid JSON matching the tool parameter schema.',
      };
      eventLog.record({
        taskId: ctx.taskId,
        step: ctx.step,
        kind: 'tool.error',
        payload: { toolName, errorType: 'validation', errorMessage: result.errorMessage },
      });
      return result;
    }

    const validated = tool.inputSchema.safeParse(parsedJson);
    if (!validated.success) {
      const result: ToolResult = {
        ok: false,
        errorType: 'validation',
        errorMessage: validated.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
        hint: 'Check required fields and types.',
      };
      eventLog.record({
        taskId: ctx.taskId,
        step: ctx.step,
        kind: 'tool.error',
        payload: { toolName, errorType: 'validation', errorMessage: result.errorMessage },
      });
      return result;
    }

    if (tool.cacheable) {
      const cached = cache.get(ctx.taskId, toolName, validated.data);
      if (cached) {
        eventLog.record({
          taskId: ctx.taskId,
          step: ctx.step,
          kind: 'tool.cache_hit',
          payload: { toolName, args: validated.data },
        });
        return cached;
      }
    }

    eventLog.record({
      taskId: ctx.taskId,
      step: ctx.step,
      kind: 'tool.start',
      payload: { toolName, args: validated.data },
    });

    const started = Date.now();
    const timeoutSignal = AbortSignal.timeout(tool.timeoutMs);
    const signal = parentSignal
      ? AbortSignal.any([parentSignal, timeoutSignal])
      : timeoutSignal;

    try {
      const result = await tool.execute(validated.data, { ...ctx, signal });
      const durationMs = Date.now() - started;

      if (result.ok && tool.cacheable) {
        cache.set(ctx.taskId, toolName, validated.data, result);
      }

      eventLog.record({
        taskId: ctx.taskId,
        step: ctx.step,
        kind: result.ok ? 'tool.done' : 'tool.error',
        durationMs,
        payload: result.ok
          ? {
              toolName,
              ...(result.artifactPath ? { artifactPath: result.artifactPath } : {}),
            }
          : {
              toolName,
              errorType: result.errorType ?? 'internal',
              errorMessage: result.errorMessage ?? 'Tool returned error',
            },
      });
      return result;
    } catch (err) {
      const durationMs = Date.now() - started;
      const isTimeout =
        (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
        timeoutSignal.aborted;
      const result: ToolResult = {
        ok: false,
        errorType: isTimeout ? 'timeout' : 'internal',
        errorMessage: isTimeout
          ? `Tool '${toolName}' timed out after ${tool.timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err),
        hint: 'Try another source, narrow the query, or proceed with existing evidence.',
      };
      eventLog.record({
        taskId: ctx.taskId,
        step: ctx.step,
        kind: 'tool.error',
        durationMs,
        payload: {
          toolName,
          errorType: result.errorType,
          errorMessage: result.errorMessage,
        },
      });
      return result;
    }
  }
}
