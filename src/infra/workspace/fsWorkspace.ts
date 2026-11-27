import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkspaceAPI } from '../types.js';

export class FsWorkspace implements WorkspaceAPI {
  readonly rootDir: string;

  constructor(baseWorkspacesDir: string, taskId: string) {
    this.rootDir = path.resolve(baseWorkspacesDir, taskId);
  }

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(path.join(this.rootDir, 'sources'), { recursive: true });
    await fs.mkdir(path.join(this.rootDir, 'notes'), { recursive: true });
  }

  private resolveSafe(relativePath: string): { abs: string; rel: string } {
    const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0')) {
      throw new Error(`Invalid workspace path: ${relativePath}`);
    }
    const abs = path.resolve(this.rootDir, cleaned);
    const rel = path.relative(this.rootDir, abs).replace(/\\/g, '/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Path escapes task workspace: ${relativePath}`);
    }
    return { abs, rel };
  }

  async writeFile(relativePath: string, content: string): Promise<{ path: string; bytes: number }> {
    const { abs, rel } = this.resolveSafe(relativePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    // Atomic write via temp file + rename so crashes never leave half-written artifacts.
    const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
    const bytes = Buffer.byteLength(content, 'utf8');
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, abs);
    return { path: rel, bytes };
  }

  async exists(relativePath: string): Promise<boolean> {
    try {
      const { abs } = this.resolveSafe(relativePath);
      await fs.access(abs);
      return true;
    } catch {
      return false;
    }
  }

  async readText(relativePath: string): Promise<string> {
    const { abs } = this.resolveSafe(relativePath);
    return fs.readFile(abs, 'utf8');
  }

  async readFileLines(
    relativePath: string,
    startLine = 1,
    endLine = 120
  ): Promise<{ path: string; totalLines: number; startLine: number; endLine: number; content: string }> {
    const { abs, rel } = this.resolveSafe(relativePath);
    const raw = await fs.readFile(abs, 'utf8');
    const lines = raw.split(/\r?\n/);
    const safeStart = Math.max(1, Math.min(startLine, lines.length || 1));
    const safeEnd = Math.max(safeStart, Math.min(endLine, lines.length));
    const slice = lines.slice(safeStart - 1, safeEnd);
    const numbered = slice.map((line, i) => `${safeStart + i}: ${line}`).join('\n');
    return {
      path: rel,
      totalLines: lines.length,
      startLine: safeStart,
      endLine: safeEnd,
      content: numbered,
    };
  }

  async listFiles(): Promise<Array<{ path: string; bytes: number }>> {
    await this.ensureInitialized();
    const results: Array<{ path: string; bytes: number }> = [];

    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          const stat = await fs.stat(full);
          results.push({
            path: path.relative(this.rootDir, full).replace(/\\/g, '/'),
            bytes: stat.size,
          });
        }
      }
    };

    await walk(this.rootDir);
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  async saveSourceDocument(meta: {
    url: string;
    title: string;
    provider: string;
    markdown: string;
  }): Promise<{ sourceId: string; path: string; charCount: number; preview: string }> {
    await this.ensureInitialized();
    const existing = await fs.readdir(path.join(this.rootDir, 'sources'));
    const nextIdx =
      existing
        .map(name => /^src_(\d+)\.md$/.exec(name)?.[1])
        .filter((n): n is string => Boolean(n))
        .reduce((max, n) => Math.max(max, Number(n)), 0) + 1;
    const sourceId = `src_${String(nextIdx).padStart(3, '0')}`;
    const relPath = `sources/${sourceId}.md`;
    const body = [
      '---',
      `source_id: ${sourceId}`,
      `url: ${meta.url}`,
      `title: ${JSON.stringify(meta.title)}`,
      `provider: ${meta.provider}`,
      `fetched_at: ${new Date().toISOString()}`,
      '---',
      '',
      meta.markdown.trim(),
      '',
    ].join('\n');

    await this.writeFile(relPath, body);
    const preview =
      meta.markdown.length > 1400
        ? `${meta.markdown.slice(0, 1400)}\n\n...[truncated; use read_artifact("${relPath}", start_line, end_line) to inspect more]`
        : meta.markdown;

    return {
      sourceId,
      path: relPath,
      charCount: meta.markdown.length,
      preview,
    };
  }
}
