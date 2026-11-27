import type { EmployeeSpec } from '../../infra/types.js';
import { RESEARCHER_SYSTEM_PROMPT } from './prompt.js';
import { verifyResearchDeliverable } from './verifier.js';

export const researcherEmployee: EmployeeSpec = {
  id: 'researcher',
  displayName: '研究数字员工 (Research Digital Employee)',
  description:
    'Autonomous long-running technical researcher capable of planning, web/GitHub search, deep reading, intermediate synthesis, and evidence-backed Markdown reporting.',
  systemPrompt: RESEARCHER_SYSTEM_PROMPT,
  allowedTools: [
    'web_search',
    'fetch_document',
    'write_artifact',
    'read_artifact',
    'list_artifacts',
    'finish_task',
  ],
  defaultBudget: {
    maxSteps: 40,
    maxTotalTokens: 1_200_000,
    maxWallTimeMs: 45 * 60 * 1000, // 45 minutes
    compactAtContextTokens: 42_000,
  },
  verifyDeliverable: verifyResearchDeliverable,
};
