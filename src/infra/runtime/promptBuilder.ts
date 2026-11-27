import type { EmployeeSpec, LlmMessage, WorkspaceAPI } from '../types.js';

/**
 * Rough token estimator (chars / 3 for mixed CJK + English JSON).
 * Deliberately conservative so compaction triggers before hitting hard model limits.
 */
export function estimateMessageTokens(msg: LlmMessage): number {
  let chars = 16;
  if (msg.role === 'assistant') {
    chars += msg.content?.length ?? 0;
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        chars += tc.name.length + tc.argumentsJson.length + 24;
      }
    }
  } else {
    chars += msg.content.length;
  }
  return Math.ceil(chars / 3);
}

export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}

/**
 * Prefix-cache friendly initialization:
 *   - messages[0] (system): 100% static EmployeeSpec.systemPrompt. Never mutated across steps.
 *   - messages[1] (user):   the task goal + workspace contract.
 */
export function buildInitialMessages(spec: EmployeeSpec, goal: string): LlmMessage[] {
  return [
    {
      role: 'system',
      content: spec.systemPrompt,
    },
    {
      role: 'user',
      content: [
        '## Assigned Task',
        goal,
        '',
        '## Workspace Rules',
        '- Persist important raw sources via `fetch_document` (automatically saved under `sources/`).',
        '- Persist your evolving plan (`plan.md`) and intermediate synthesis notes (`notes/*.md`) via `write_artifact` so work survives interruptions.',
        '- When ready, write the final deliverable to `report.md` and call `finish_task`.',
      ].join('\n'),
    },
  ];
}

/**
 * Builds a dynamic user-lane message appended ONLY when resuming after interruption/crash.
 * Placing dynamic state in the user lane keeps the static system prompt prefix intact.
 */
export async function buildResumeNotice(
  workspace: WorkspaceAPI,
  fromStep: number,
  remainingSteps: number
): Promise<LlmMessage> {
  const files = await workspace.listFiles();
  const fileList =
    files.length > 0
      ? files.map(f => `- ${f.path} (${f.bytes} bytes)`).join('\n')
      : '(no files written yet)';

  return {
    role: 'user',
    content: [
      `[RUNTIME NOTICE: Process resumed cleanly from checkpoint step ${fromStep}. Remaining step budget: ${remainingSteps}.]`,
      'Current files already persisted in your workspace (do NOT re-fetch sources you already have):',
      fileList,
      'Continue your work from where you left off.',
    ].join('\n'),
  };
}
