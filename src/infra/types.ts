import type { z } from 'zod';

/**
 * Core contracts for the Digital Employee Runtime (Public Infra Layer).
 *
 * Dependency rule:
 *   employees/*  --->  infra/*
 *   infra/*      -X->  employees/* (FORBIDDEN)
 *
 * Infra never imports any role-specific prompts, research heuristics, or business logic.
 */

export type TaskStatus = 'running' | 'interrupted' | 'completed' | 'failed';

export interface BudgetConfig {
  maxSteps: number;
  maxTotalTokens: number;
  maxWallTimeMs: number;
  compactAtContextTokens: number;
}

export interface TaskRecord {
  id: string;
  employeeId: string;
  goal: string;
  status: TaskStatus;
  currentStep: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  compactionCount: number;
  finalReportPath: string | null;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface LlmToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface CheckpointRecord {
  taskId: string;
  step: number;
  messages: LlmMessage[];
  planSnapshot: string | null;
  createdAt: number;
}

export type TaskEventKind =
  | 'task.started'
  | 'task.resumed'
  | 'task.interrupted'
  | 'task.completed'
  | 'task.failed'
  | 'llm.call'
  | 'llm.retry'
  | 'llm.error'
  | 'tool.start'
  | 'tool.cache_hit'
  | 'tool.done'
  | 'tool.error'
  | 'context.compact'
  | 'guardrail.triggered'
  | 'deliverable.rejected';

export interface TaskEvent {
  seq: number;
  taskId: string;
  step: number;
  kind: TaskEventKind;
  durationMs: number | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface LlmUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface LlmToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmChatRequest {
  messages: LlmMessage[];
  tools: LlmToolSchema[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmChatResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
  finishReason: string;
  usage: LlmUsage;
  latencyMs: number;
  model: string;
}

export interface LlmClient {
  readonly model: string;
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;
}

export interface WorkspaceAPI {
  readonly rootDir: string;
  writeFile(relativePath: string, content: string): Promise<{ path: string; bytes: number }>;
  readFileLines(
    relativePath: string,
    startLine?: number,
    endLine?: number
  ): Promise<{ path: string; totalLines: number; startLine: number; endLine: number; content: string }>;
  listFiles(): Promise<Array<{ path: string; bytes: number }>>;
  exists(relativePath: string): Promise<boolean>;
  readText(relativePath: string): Promise<string>;
  saveSourceDocument(meta: {
    url: string;
    title: string;
    provider: string;
    markdown: string;
  }): Promise<{ sourceId: string; path: string; charCount: number; preview: string }>;
}

export interface ToolContext {
  taskId: string;
  step: number;
  workspace: WorkspaceAPI;
  signal: AbortSignal;
  faults: FaultConfig;
}

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  errorType?: 'validation' | 'timeout' | 'network' | 'http_error' | 'not_found' | 'internal';
  errorMessage?: string;
  hint?: string;
  artifactPath?: string;
}

export interface ToolDefinition<TInput = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  jsonSchema: Record<string, unknown>;
  timeoutMs: number;
  cacheable: boolean;
  execute(input: TInput, ctx: ToolContext): Promise<ToolResult>;
}

export interface VerifyContext {
  taskId: string;
  goal: string;
  reportPath: string;
  workspace: WorkspaceAPI;
}

export interface DeliverableVerification {
  ok: boolean;
  issues: string[];
}

export interface EmployeeSpec {
  id: string;
  displayName: string;
  description: string;
  /** Must stay static across turns so upstream LLM prefix caches stay warm. */
  systemPrompt: string;
  allowedTools: string[];
  defaultBudget: BudgetConfig;
  verifyDeliverable?: (ctx: VerifyContext) => Promise<DeliverableVerification>;
}

export interface FaultConfig {
  /** Force-crash the engine after completing step N (simulates SIGKILL / pod eviction). */
  crashAfterStep?: number;
  /** Inject a transient 503 error on the first LLM request to demonstrate backoff retry. */
  llm503Once?: boolean;
  /** Inject a timeout error on the first web fetch call to demonstrate graceful recovery. */
  fetchTimeoutOnce?: boolean;
}
