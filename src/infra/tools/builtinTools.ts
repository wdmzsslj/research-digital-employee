import { z } from 'zod';
import type { ToolDefinition } from '../types.js';
import { runOpenSearch } from './searchProviders.js';
import { fetchDocumentAsMarkdown } from './webFetcher.js';

export interface BuiltinToolsConfig {
  searxngUrl?: string;
}

export function createBuiltinTools(config: BuiltinToolsConfig = {}): ToolDefinition<any>[] {
  let injectedFetchTimeoutFired = false;

  const webSearchTool: ToolDefinition<{
    query: string;
    source?: 'auto' | 'web' | 'github';
    max_results?: number;
  }> = {
    name: 'web_search',
    description:
      'Search the web or GitHub repositories using free/open-source search providers. Returns ranked titles, URLs, and snippets.',
    inputSchema: z.object({
      query: z.string().min(2).max(300),
      source: z.enum(['auto', 'web', 'github']).optional(),
      max_results: z.number().int().min(1).max(10).optional(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query keywords.' },
        source: {
          type: 'string',
          enum: ['auto', 'web', 'github'],
          description: 'Use "github" for official repositories/architecture docs, or "auto" for general web search.',
        },
        max_results: { type: 'integer', minimum: 1, maximum: 10, default: 6 },
      },
      required: ['query'],
    },
    timeoutMs: 25_000,
    cacheable: true,
    async execute(input, ctx) {
      const output = await runOpenSearch({
        query: input.query,
        source: input.source ?? 'auto',
        maxResults: input.max_results ?? 6,
        searxngUrl: config.searxngUrl,
        signal: ctx.signal,
      });
      if (output.hits.length === 0) {
        return {
          ok: false,
          errorType: 'not_found',
          errorMessage: `No search results for "${input.query}".`,
          data: { warnings: output.warnings },
          hint: 'Try broader English keywords or switch source to "github".',
        };
      }
      return { ok: true, data: output };
    },
  };

  const fetchDocumentTool: ToolDefinition<{ url: string }> = {
    name: 'fetch_document',
    description:
      'Fetch a web page or GitHub file, extract clean Markdown, persist the full document into workspace sources/src_XXX.md, and return metadata + preview. Use read_artifact to inspect deeper sections.',
    inputSchema: z.object({
      url: z.string().url(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public HTTP/HTTPS URL to fetch.' },
      },
      required: ['url'],
    },
    timeoutMs: 30_000,
    cacheable: true,
    async execute(input, ctx) {
      if (ctx.faults.fetchTimeoutOnce && !injectedFetchTimeoutFired) {
        injectedFetchTimeoutFired = true;
        return {
          ok: false,
          errorType: 'timeout',
          errorMessage: `Injected transient timeout fetching ${input.url}`,
          hint: 'You may retry this URL or fetch an alternative authoritative source.',
        };
      }
      try {
        const doc = await fetchDocumentAsMarkdown(input.url, ctx.signal);
        const saved = await ctx.workspace.saveSourceDocument(doc);
        return {
          ok: true,
          artifactPath: saved.path,
          data: {
            source_id: saved.sourceId,
            path: saved.path,
            url: doc.url,
            title: doc.title,
            extractor: doc.provider,
            char_count: saved.charCount,
            preview: saved.preview,
          },
        };
      } catch (err) {
        return {
          ok: false,
          errorType: 'network',
          errorMessage: err instanceof Error ? err.message : String(err),
          hint: 'Skip this URL or pick another source from search results.',
        };
      }
    },
  };

  const writeArtifactTool: ToolDefinition<{ path: string; content: string }> = {
    name: 'write_artifact',
    description:
      'Persist intermediate notes, evolving research plans (e.g. plan.md, notes/topic.md), or the final Markdown report (report.md) inside the task workspace.',
    inputSchema: z.object({
      path: z.string().min(1).max(200),
      content: z.string().min(1),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside workspace, e.g. "plan.md", "notes/claude_code.md", "report.md".',
        },
        content: { type: 'string', description: 'Full UTF-8 file content to write atomically.' },
      },
      required: ['path', 'content'],
    },
    timeoutMs: 10_000,
    cacheable: false,
    async execute(input, ctx) {
      const saved = await ctx.workspace.writeFile(input.path, input.content);
      return {
        ok: true,
        artifactPath: saved.path,
        data: saved,
      };
    },
  };

  const readArtifactTool: ToolDefinition<{
    path: string;
    start_line?: number;
    end_line?: number;
  }> = {
    name: 'read_artifact',
    description:
      'Read lines from any previously saved file in the workspace (sources/, notes/, plan.md, report.md).',
    inputSchema: z.object({
      path: z.string().min(1).max(200),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative workspace file path.' },
        start_line: { type: 'integer', minimum: 1, default: 1 },
        end_line: { type: 'integer', minimum: 1, default: 120 },
      },
      required: ['path'],
    },
    timeoutMs: 10_000,
    cacheable: false,
    async execute(input, ctx) {
      if (!(await ctx.workspace.exists(input.path))) {
        return {
          ok: false,
          errorType: 'not_found',
          errorMessage: `Workspace file not found: ${input.path}`,
          hint: 'Call list_artifacts to inspect available files.',
        };
      }
      const data = await ctx.workspace.readFileLines(
        input.path,
        input.start_line ?? 1,
        input.end_line ?? 120
      );
      return { ok: true, data };
    },
  };

  const listArtifactsTool: ToolDefinition<Record<string, never>> = {
    name: 'list_artifacts',
    description: 'List all files currently persisted in this task workspace with their sizes.',
    inputSchema: z.object({}),
    jsonSchema: {
      type: 'object',
      properties: {},
    },
    timeoutMs: 10_000,
    cacheable: false,
    async execute(_input, ctx) {
      const files = await ctx.workspace.listFiles();
      return { ok: true, data: { files } };
    },
  };

  const finishTaskTool: ToolDefinition<{ report_path: string; summary: string }> = {
    name: 'finish_task',
    description:
      'Declare the task complete after writing and reviewing the final deliverable file in the workspace.',
    inputSchema: z.object({
      report_path: z.string().min(1).max(200),
      summary: z.string().min(10).max(2000),
    }),
    jsonSchema: {
      type: 'object',
      properties: {
        report_path: {
          type: 'string',
          description: 'Workspace relative path of the final deliverable, e.g. "report.md".',
        },
        summary: {
          type: 'string',
          description: 'Concise executive summary of findings and deliverable location.',
        },
      },
      required: ['report_path', 'summary'],
    },
    timeoutMs: 10_000,
    cacheable: false,
    async execute(input, ctx) {
      if (!(await ctx.workspace.exists(input.report_path))) {
        return {
          ok: false,
          errorType: 'not_found',
          errorMessage: `Deliverable file "${input.report_path}" does not exist yet.`,
          hint: 'Write the report with write_artifact first, then call finish_task.',
        };
      }
      return {
        ok: true,
        artifactPath: input.report_path,
        data: {
          accepted: true,
          report_path: input.report_path,
          summary: input.summary,
        },
      };
    },
  };

  return [
    webSearchTool,
    fetchDocumentTool,
    writeArtifactTool,
    readArtifactTool,
    listArtifactsTool,
    finishTaskTool,
  ];
}
