import type { LlmClient, LlmMessage, WorkspaceAPI } from '../types.js';
import { estimateMessagesTokens } from './promptBuilder.js';

export interface CompactionOutcome {
  compacted: boolean;
  tokensBefore: number;
  tokensAfter: number;
  droppedMessages: number;
  messages: LlmMessage[];
}

/**
 * Find a safe cut index in `messages` so we keep:
 *   - prefix: messages[0..1] (static system prompt + original user goal)
 *   - tail:   last `keepTailCount` messages, adjusted backward so we never split
 *             an `assistant(toolCalls)` away from its `tool` result messages.
 */
export function findSafeTailStart(messages: readonly LlmMessage[], keepTailCount = 6): number {
  if (messages.length <= 2 + keepTailCount) {
    return messages.length;
  }
  let idx = messages.length - keepTailCount;
  while (idx > 2 && messages[idx].role === 'tool') {
    idx--;
  }
  // If we landed on an assistant message that has toolCalls, that's a clean boundary;
  // if we landed right after one (on a user/assistant without orphan tools), also clean.
  return Math.max(2, idx);
}

function deterministicSummary(dropped: readonly LlmMessage[], workspaceFiles: string[]): string {
  const toolCalls: string[] = [];
  const assistantSnippets: string[] = [];

  for (const msg of dropped) {
    if (msg.role === 'assistant') {
      if (msg.content && msg.content.trim()) {
        assistantSnippets.push(msg.content.trim().slice(0, 180));
      }
      for (const tc of msg.toolCalls ?? []) {
        toolCalls.push(`${tc.name}(${tc.argumentsJson.slice(0, 100)})`);
      }
    }
  }

  return [
    '[COMPACTED EXECUTION HISTORY — older steps summarized to protect context budget]',
    `Dropped ${dropped.length} earlier messages.`,
    toolCalls.length > 0 ? `Earlier tool actions:\n- ${toolCalls.slice(-15).join('\n- ')}` : '',
    assistantSnippets.length > 0
      ? `Earlier reasoning highlights:\n- ${assistantSnippets.slice(-5).join('\n- ')}`
      : '',
    workspaceFiles.length > 0
      ? `Persisted workspace artifacts (authoritative evidence — read via read_artifact if needed):\n- ${workspaceFiles.join('\n- ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function compactMessagesIfNeeded(options: {
  messages: LlmMessage[];
  thresholdTokens: number;
  llm: LlmClient;
  workspace: WorkspaceAPI;
  signal?: AbortSignal;
}): Promise<CompactionOutcome> {
  const tokensBefore = estimateMessagesTokens(options.messages);
  if (tokensBefore < options.thresholdTokens) {
    return {
      compacted: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      droppedMessages: 0,
      messages: options.messages,
    };
  }

  const tailStart = findSafeTailStart(options.messages, 6);
  if (tailStart <= 2) {
    return {
      compacted: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      droppedMessages: 0,
      messages: options.messages,
    };
  }

  const prefix = options.messages.slice(0, 2); // Static system prompt + original goal
  const middle = options.messages.slice(2, tailStart);
  const tail = options.messages.slice(tailStart);

  const files = (await options.workspace.listFiles()).map(f => `${f.path} (${f.bytes}B)`);

  let summaryText = deterministicSummary(middle, files);
  try {
    const serializedMiddle = middle
      .map(m => {
        if (m.role === 'tool') return `[tool:${m.name}] ${m.content.slice(0, 600)}`;
        if (m.role === 'assistant') {
          const calls = (m.toolCalls ?? []).map(c => `${c.name}(${c.argumentsJson})`).join(', ');
          return `[assistant] ${m.content ?? ''} ${calls ? `CALLS: ${calls}` : ''}`;
        }
        return `[${m.role}] ${m.content.slice(0, 600)}`;
      })
      .join('\n')
      .slice(0, 24_000);

    const res = await options.llm.chat({
      messages: [
        {
          role: 'system',
          content:
            'Summarize the earlier agent execution steps concisely in Markdown. Preserve: (1) key facts found with exact workspace file paths (sources/src_XXX.md, notes/...), (2) failed URLs/queries not to repeat, (3) remaining open questions. Max 450 words.',
        },
        {
          role: 'user',
          content: `Workspace files:\n${files.join('\n') || '(none)'}\n\nEarlier trace:\n${serializedMiddle}`,
        },
      ],
      tools: [],
      temperature: 0.1,
      maxTokens: 900,
      signal: options.signal,
    });

    if (res.content && res.content.trim().length > 40) {
      summaryText = [
        '[COMPACTED EXECUTION HISTORY — summarized to fit context budget]',
        res.content.trim(),
        '',
        'Persisted workspace artifacts (use read_artifact to verify exact quotes):',
        files.map(f => `- ${f}`).join('\n') || '(none)',
      ].join('\n');
    }
  } catch {
    // Non-fatal: deterministic summary is already prepared as a safe fallback.
  }

  const nextMessages: LlmMessage[] = [
    ...prefix,
    { role: 'user', content: summaryText },
    ...tail,
  ];
  const tokensAfter = estimateMessagesTokens(nextMessages);

  return {
    compacted: true,
    tokensBefore,
    tokensAfter,
    droppedMessages: middle.length,
    messages: nextMessages,
  };
}
