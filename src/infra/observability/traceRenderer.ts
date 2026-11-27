import type { TaskEvent, TaskRecord } from '../types.js';

function formatTime(ts: number): string {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

function formatPct(num: number, den: number): string {
  if (den <= 0) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

export function renderTraceMarkdown(
  task: TaskRecord,
  events: readonly TaskEvent[],
  workspaceFiles: ReadonlyArray<{ path: string; bytes: number }>
): string {
  const llmCalls = events.filter(e => e.kind === 'llm.call');
  const llmRetries = events.filter(e => e.kind === 'llm.retry');
  const toolCalls = events.filter(e => e.kind === 'tool.done' || e.kind === 'tool.error');
  const toolCacheHits = events.filter(e => e.kind === 'tool.cache_hit');
  const toolErrors = events.filter(e => e.kind === 'tool.error');
  const compactions = events.filter(e => e.kind === 'context.compact');
  const guardrails = events.filter(e => e.kind === 'guardrail.triggered');
  const totalLlmLatencyMs = llmCalls.reduce((s, e) => s + (e.durationMs ?? 0), 0);

  const lines: string[] = [
    `# Execution Trace Report — \`${task.id}\``,
    '',
    '## 1. Task Overview',
    '',
    `| Metric | Value |`,
    `| :--- | :--- |`,
    `| Task ID | \`${task.id}\` |`,
    `| Employee | \`${task.employeeId}\` |`,
    `| Status | **${task.status}** |`,
    `| Steps Completed | ${task.currentStep} |`,
    `| LLM Calls / Retries | ${llmCalls.length} / ${llmRetries.length} |`,
    `| Tool Executions / Cache Hits / Errors | ${toolCalls.length} / ${toolCacheHits.length} / ${toolErrors.length} |`,
    `| Context Compactions | ${compactions.length} |`,
    `| Guardrail Triggers | ${guardrails.length} |`,
    `| Total Tokens (Input / Cached / Output) | ${task.totalInputTokens} / ${task.totalCachedTokens} / ${task.totalOutputTokens} |`,
    `| Prefix Cache Hit Rate | **${formatPct(task.totalCachedTokens, task.totalInputTokens)}** |`,
    `| Cumulative LLM Latency | ${(totalLlmLatencyMs / 1000).toFixed(2)}s |`,
    `| Final Deliverable | ${task.finalReportPath ? `\`${task.finalReportPath}\`` : 'N/A'} |`,
    `| Created / Updated | ${formatTime(task.createdAt)} → ${formatTime(task.updatedAt)} |`,
    '',
    `> **Goal:** ${task.goal}`,
    '',
  ];

  if (task.failureReason) {
    lines.push('## 2. Failure / Interruption Diagnosis', '');
    lines.push(`- **Reason:** ${task.failureReason}`);
    const lastErr = [...events]
      .reverse()
      .find(
        e =>
          e.kind === 'guardrail.triggered' ||
          e.kind === 'task.failed' ||
          e.kind === 'llm.error' ||
          e.kind === 'task.interrupted' ||
          e.kind === 'tool.error'
      );
    if (lastErr) {
      lines.push(
        `- **Last Diagnostic Event:** seq=#${lastErr.seq}, step=${lastErr.step}, kind=\`${lastErr.kind}\`, payload=\`${JSON.stringify(lastErr.payload)}\``
      );
    }
    lines.push(`- **Recovery Command:** \`pnpm resume -- ${task.id}\``, '');
  }

  lines.push('## 3. Persisted Workspace Artifacts', '');
  if (workspaceFiles.length === 0) {
    lines.push('_(No files written)_', '');
  } else {
    for (const f of workspaceFiles) {
      lines.push(`- \`${f.path}\` (${f.bytes} bytes)`);
    }
    lines.push('');
  }

  lines.push('## 4. Chronological Event Timeline', '');
  lines.push('| Seq | Time (UTC) | Step | Event | Duration | Details |');
  lines.push('| :---: | :---: | :---: | :--- | :---: | :--- |');
  for (const e of events) {
    const dur = e.durationMs !== null ? `${e.durationMs}ms` : '-';
    const detail = JSON.stringify(e.payload).replace(/\|/g, '\\|').slice(0, 220);
    lines.push(`| ${e.seq} | ${formatTime(e.createdAt)} | ${e.step} | \`${e.kind}\` | ${dur} | \`${detail}\` |`);
  }
  lines.push('');

  return lines.join('\n');
}
