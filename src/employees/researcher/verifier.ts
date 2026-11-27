import type { DeliverableVerification, VerifyContext } from '../../infra/types.js';

/**
 * Role-specific deliverable quality gate executed before accepting `finish_task`.
 * Keeps the runtime generic while enforcing research rigor (evidence files + citations + structure).
 */
export async function verifyResearchDeliverable(
  ctx: VerifyContext
): Promise<DeliverableVerification> {
  const issues: string[] = [];

  if (!(await ctx.workspace.exists(ctx.reportPath))) {
    return { ok: false, issues: [`Report file "${ctx.reportPath}" does not exist.`] };
  }

  const content = await ctx.workspace.readText(ctx.reportPath);
  const trimmed = content.trim();
  const files = await ctx.workspace.listFiles();
  const sourceFiles = files.filter(f => /^sources\/src_\d+\.md$/.test(f.path));

  if (trimmed.length < 800) {
    issues.push(
      `Report is too short (${trimmed.length} chars; expected >= 800 chars for a substantive research report).`
    );
  }

  const headingCount = (trimmed.match(/^#{1,3}\s+.+$/gm) ?? []).length;
  if (headingCount < 3) {
    issues.push(`Report lacks clear Markdown section structure (found ${headingCount} headings, need >= 3).`);
  }

  if (sourceFiles.length < 2) {
    issues.push(
      `Insufficient primary evidence archived in workspace (found ${sourceFiles.length} source files under sources/, need >= 2 fetched documents).`
    );
  }

  const hasSourceIdCitation = /\bsrc_\d{3}\b/.test(trimmed);
  const hasHttpReference = /https?:\/\/[^\s)]+/.test(trimmed);
  if (!hasSourceIdCitation && !hasHttpReference) {
    issues.push(
      'Report contains no verifiable citations (expected inline [src_XXX] citations and/or reference URLs).'
    );
  }

  return { ok: issues.length === 0, issues };
}
