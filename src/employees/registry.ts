import type { EmployeeSpec } from '../infra/types.js';
import { researcherEmployee } from './researcher/spec.js';

/**
 * Second lightweight employee definition proving multi-role extensibility:
 * adding a new role requires ZERO changes to `src/infra/*` — only a declarative spec.
 */
const docReviewerEmployee: EmployeeSpec = {
  id: 'doc-reviewer',
  displayName: '文档评审数字员工 (Document Reviewer)',
  description:
    'Reviews technical specifications or reports persisted in the workspace for logical gaps, missing evidence, and clarity.',
  systemPrompt: [
    'You are a rigorous Technical Document Reviewer.',
    'Inspect workspace artifacts via list_artifacts / read_artifact, evaluate completeness, factual grounding, and structural clarity.',
    'Write an actionable review checklist to review.md via write_artifact and call finish_task(report_path="review.md", summary=...).',
  ].join('\n'),
  allowedTools: ['list_artifacts', 'read_artifact', 'write_artifact', 'finish_task'],
  defaultBudget: {
    maxSteps: 12,
    maxTotalTokens: 120_000,
    maxWallTimeMs: 10 * 60 * 1000,
    compactAtContextTokens: 32_000,
  },
};

const EMPLOYEES = new Map<string, EmployeeSpec>([
  [researcherEmployee.id, researcherEmployee],
  [docReviewerEmployee.id, docReviewerEmployee],
]);

export function getEmployeeSpec(id: string): EmployeeSpec {
  const spec = EMPLOYEES.get(id);
  if (!spec) {
    throw new Error(
      `Unknown employee "${id}". Available employees: ${[...EMPLOYEES.keys()].join(', ')}`
    );
  }
  return spec;
}

export function listEmployeeSpecs(): EmployeeSpec[] {
  return [...EMPLOYEES.values()];
}
