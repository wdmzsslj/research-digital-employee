import OpenAI from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { LlmChatRequest, LlmChatResponse, LlmClient, LlmMessage, LlmToolCall } from '../types.js';

export interface RetryEvent {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  statusCode?: number;
  reason: string;
}

export interface DeepSeekClientOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
  maxAttempts?: number;
  baseBackoffMs?: number;
  capBackoffMs?: number;
  timeoutMs?: number;
  onRetry?: (event: RetryEvent) => void;
  /** Optional hook for fault injection in tests or CLI demos. */
  beforeAttempt?: (attempt: number) => void;
  /** Injectable sleep for deterministic unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const RETRYABLE_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504]);

export class LlmGatewayError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number
  ) {
    super(message);
    this.name = 'LlmGatewayError';
  }
}

export function classifyLlmError(err: unknown): LlmGatewayError {
  if (err instanceof LlmGatewayError) return err;
  const record = err as { status?: number; code?: string; message?: string; name?: string };
  const status = typeof record?.status === 'number' ? record.status : undefined;
  const message = record?.message ?? String(err);

  if (status !== undefined) {
    return new LlmGatewayError(message, RETRYABLE_STATUSES.has(status), status);
  }
  const code = record?.code ?? '';
  const transientNetwork =
    record?.name === 'APIConnectionTimeoutError' ||
    record?.name === 'APIConnectionError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(
      code
    ) ||
    /timeout|network|socket|fetch failed/i.test(message);

  return new LlmGatewayError(message, transientNetwork, status);
}

export function computeBackoffMs(attempt: number, baseMs: number, capMs: number): number {
  const raw = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  // Lower-half jitter [0.5 * raw, raw] spreads retry storms while keeping a hard upper bound.
  return Math.round(raw * (0.5 + 0.5 * Math.random()));
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('Aborted');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function toOpenAiMessages(messages: LlmMessage[]): ChatCompletionMessageParam[] {
  return messages.map(msg => {
    if (msg.role === 'system') return { role: 'system', content: msg.content };
    if (msg.role === 'user') return { role: 'user', content: msg.content };
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
    }
    return {
      role: 'assistant',
      content: msg.content ?? '',
      ...(msg.toolCalls && msg.toolCalls.length > 0
        ? {
            tool_calls: msg.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function' as const,
              function: {
                name: tc.name,
                arguments: tc.argumentsJson,
              },
            })),
          }
        : {}),
    };
  });
}

export class DeepSeekLlmClient implements LlmClient {
  readonly model: string;
  private readonly sdk: OpenAI;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly capBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly onRetry?: (event: RetryEvent) => void;
  private readonly beforeAttempt?: (attempt: number) => void;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: DeepSeekClientOptions) {
    this.model = options.model ?? 'deepseek-flash';
    this.sdk = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL ?? 'https://api.deepseek.com',
      // Disable SDK internal retries so our gateway owns backoff, classification, and event logging.
      maxRetries: 0,
      timeout: options.timeoutMs ?? 120_000,
    });
    this.maxAttempts = options.maxAttempts ?? 4;
    this.baseBackoffMs = options.baseBackoffMs ?? 2_000;
    this.capBackoffMs = options.capBackoffMs ?? 20_000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.onRetry = options.onRetry;
    this.beforeAttempt = options.beforeAttempt;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const tools: ChatCompletionTool[] = request.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const started = Date.now();
      try {
        this.beforeAttempt?.(attempt);

        const completion = await this.sdk.chat.completions.create(
          {
            model: this.model,
            messages: toOpenAiMessages(request.messages),
            ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
            temperature: request.temperature ?? 0.2,
            ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
          },
          {
            timeout: this.timeoutMs,
            signal: request.signal,
          }
        );

        const choice = completion.choices[0];
        if (!choice) {
          throw new LlmGatewayError('Empty choices returned from LLM', true);
        }

        const toolCalls: LlmToolCall[] = (choice.message.tool_calls ?? [])
          .filter(tc => tc.type === 'function')
          .map(tc => ({
            id: tc.id,
            name: tc.function.name,
            argumentsJson: tc.function.arguments ?? '{}',
          }));

        const rawUsage = completion.usage as
          | {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_cache_hit_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
            }
          | undefined;

        const cachedInputTokens =
          rawUsage?.prompt_cache_hit_tokens ??
          rawUsage?.prompt_tokens_details?.cached_tokens ??
          0;

        return {
          content: choice.message.content ?? null,
          toolCalls,
          finishReason: choice.finish_reason ?? 'stop',
          usage: {
            inputTokens: rawUsage?.prompt_tokens ?? 0,
            cachedInputTokens,
            outputTokens: rawUsage?.completion_tokens ?? 0,
          },
          latencyMs: Date.now() - started,
          model: completion.model ?? this.model,
        };
      } catch (err) {
        if (request.signal?.aborted) {
          throw err;
        }
        const classified = classifyLlmError(err);
        if (!classified.retryable || attempt >= this.maxAttempts) {
          throw classified;
        }
        const delayMs = computeBackoffMs(attempt, this.baseBackoffMs, this.capBackoffMs);
        this.onRetry?.({
          attempt,
          maxAttempts: this.maxAttempts,
          delayMs,
          statusCode: classified.statusCode,
          reason: classified.message,
        });
        await this.sleep(delayMs, request.signal);
      }
    }

    throw new LlmGatewayError('Unreachable retry exit', false);
  }
}

/**
 * Reusable retry wrapper for any LlmClient (used in unit tests and custom providers).
 */
export class RetryingLlmClient implements LlmClient {
  readonly model: string;

  constructor(
    private readonly inner: LlmClient,
    private readonly opts: {
      maxAttempts?: number;
      baseBackoffMs?: number;
      capBackoffMs?: number;
      onRetry?: (event: RetryEvent) => void;
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    } = {}
  ) {
    this.model = inner.model;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const maxAttempts = this.opts.maxAttempts ?? 4;
    const baseMs = this.opts.baseBackoffMs ?? 1000;
    const capMs = this.opts.capBackoffMs ?? 15000;
    const sleep = this.opts.sleep ?? defaultSleep;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.inner.chat(request);
      } catch (err) {
        const classified = classifyLlmError(err);
        if (!classified.retryable || attempt >= maxAttempts) {
          throw classified;
        }
        const delayMs = computeBackoffMs(attempt, baseMs, capMs);
        this.opts.onRetry?.({
          attempt,
          maxAttempts,
          delayMs,
          statusCode: classified.statusCode,
          reason: classified.message,
        });
        await sleep(delayMs, request.signal);
      }
    }
    throw new LlmGatewayError('Exhausted retries', false);
  }
}
