import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolResult } from '../types.js';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export function buildToolCacheKey(toolName: string, args: unknown): string {
  return createHash('sha256')
    .update(`${toolName}:${stableStringify(args)}`)
    .digest('hex');
}

export class ToolCache {
  constructor(private readonly db: DatabaseSync) {}

  get(taskId: string, toolName: string, args: unknown): ToolResult | null {
    const key = buildToolCacheKey(toolName, args);
    const row = this.db
      .prepare('SELECT result_json FROM tool_cache WHERE task_id = ? AND cache_key = ?')
      .get(taskId, key) as { result_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.result_json) as ToolResult;
  }

  set(taskId: string, toolName: string, args: unknown, result: ToolResult): void {
    const key = buildToolCacheKey(toolName, args);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tool_cache (task_id, cache_key, tool_name, result_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(taskId, key, toolName, JSON.stringify(result), Date.now());
  }
}
