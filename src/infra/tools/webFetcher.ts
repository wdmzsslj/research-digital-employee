import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

export interface FetchedDocument {
  url: string;
  title: string;
  markdown: string;
  provider: 'local-readability' | 'raw-text' | 'jina-reader';
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB guard per fetched page

function assertPublicHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    throw new Error(`Blocked private/local address: ${host}`);
  }
  return parsed;
}

/**
 * GitHub blob URLs return a heavy SPA shell; map them to raw.githubusercontent.com for clean Markdown/code.
 */
function rewriteGithubBlobToRaw(url: URL): string | null {
  if (url.hostname !== 'github.com') return null;
  const match = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!match) return null;
  return `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}/${match[4]}`;
}

function htmlToCleanMarkdown(html: string, url: string): { title: string; markdown: string } {
  const { document } = parseHTML(html);
  // Remove noisy elements before Readability/fallback extraction
  for (const el of document.querySelectorAll('script, style, noscript, svg, iframe')) {
    el.remove();
  }

  const reader = new Readability(document as unknown as Document);
  const article = reader.parse();

  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  });

  if (article && article.content && article.textContent && article.textContent.trim().length > 200) {
    const md = turndown.turndown(article.content);
    return {
      title: article.title?.trim() || document.title?.trim() || url,
      markdown: md.trim(),
    };
  }

  const bodyHtml = document.body?.innerHTML ?? '';
  const fallbackMd = bodyHtml ? turndown.turndown(bodyHtml).trim() : '';
  return {
    title: document.title?.trim() || url,
    markdown: fallbackMd,
  };
}

async function fetchViaJinaReader(targetUrl: string, signal: AbortSignal): Promise<FetchedDocument> {
  const resp = await fetch(`https://r.jina.ai/${targetUrl}`, {
    headers: {
      Accept: 'text/markdown',
      'User-Agent': USER_AGENT,
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Jina Reader HTTP ${resp.status}`);
  }
  const text = (await resp.text()).slice(0, MAX_RESPONSE_BYTES);
  const titleMatch = /^Title:\s*(.+)$/m.exec(text);
  return {
    url: targetUrl,
    title: titleMatch?.[1]?.trim() || targetUrl,
    markdown: text.trim(),
    provider: 'jina-reader',
  };
}

export async function fetchDocumentAsMarkdown(
  rawUrl: string,
  signal: AbortSignal
): Promise<FetchedDocument> {
  const parsed = assertPublicHttpUrl(rawUrl);
  const effectiveUrl = rewriteGithubBlobToRaw(parsed) ?? parsed.href;

  try {
    const resp = await fetch(effectiveUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/markdown, text/plain, text/html;q=0.9, */*;q=0.5',
      },
      redirect: 'follow',
      signal,
    });

    if (resp.ok) {
      const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
      const text = (await resp.text()).slice(0, MAX_RESPONSE_BYTES);

      if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
        return {
          url: parsed.href,
          title: parsed.pathname.split('/').pop() || parsed.hostname,
          markdown: text.trim(),
          provider: 'raw-text',
        };
      }

      if (contentType.includes('application/json')) {
        return {
          url: parsed.href,
          title: parsed.pathname.split('/').pop() || parsed.hostname,
          markdown: `\`\`\`json\n${text.slice(0, 40_000)}\n\`\`\``,
          provider: 'raw-text',
        };
      }

      const extracted = htmlToCleanMarkdown(text, parsed.href);
      if (extracted.markdown.length >= 250) {
        return {
          url: parsed.href,
          title: extracted.title,
          markdown: extracted.markdown,
          provider: 'local-readability',
        };
      }
    }
  } catch {
    // Fall through to Jina Reader fallback below
  }

  return fetchViaJinaReader(parsed.href, signal);
}
