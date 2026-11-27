import { parseHTML } from 'linkedom';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  provider: string;
}

export interface SearchOutput {
  query: string;
  provider: string;
  fallbackUsed: boolean;
  hits: SearchHit[];
  warnings: string[];
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function searchSearXNG(
  query: string,
  maxResults: number,
  searxngUrl: string,
  signal: AbortSignal
): Promise<SearchHit[]> {
  const endpoint = `${searxngUrl.replace(/\/$/, '')}/search?q=${encodeURIComponent(query)}&format=json`;
  const resp = await fetch(endpoint, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`SearXNG HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? [])
    .filter(r => Boolean(r.url && r.title))
    .slice(0, maxResults)
    .map(r => ({
      title: String(r.title).trim(),
      url: String(r.url).trim(),
      snippet: String(r.content ?? '').trim().slice(0, 320),
      provider: 'searxng',
    }));
}

function decodeDdgRedirect(href: string): string {
  try {
    const normalized = href.startsWith('//') ? `https:${href}` : href;
    const parsed = new URL(normalized, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.href;
  } catch {
    return href;
  }
}

async function searchDuckDuckGoHtml(
  query: string,
  maxResults: number,
  signal: AbortSignal
): Promise<SearchHit[]> {
  const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const resp = await fetch(endpoint, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`DuckDuckGo HTTP ${resp.status}`);
  }
  const html = await resp.text();
  const { document } = parseHTML(html);
  const hits: SearchHit[] = [];

  const resultNodes = document.querySelectorAll('.result');
  for (const node of resultNodes) {
    if (hits.length >= maxResults) break;
    const link = node.querySelector('a.result__a');
    if (!link) continue;
    const rawHref = link.getAttribute('href') ?? '';
    const url = decodeDdgRedirect(rawHref);
    if (!url.startsWith('http')) continue;
    const title = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
    const snippetEl = node.querySelector('.result__snippet');
    const snippet = (snippetEl?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    hits.push({ title, url, snippet: snippet.slice(0, 320), provider: 'duckduckgo' });
  }

  return hits;
}

async function searchGitHubRepos(
  query: string,
  maxResults: number,
  signal: AbortSignal
): Promise<SearchHit[]> {
  const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(
    query
  )}&sort=stars&order=desc&per_page=${Math.min(maxResults, 10)}`;
  const resp = await fetch(endpoint, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'research-digital-employee/0.1',
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`GitHub Search HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as {
    items?: Array<{
      full_name?: string;
      html_url?: string;
      description?: string;
      stargazers_count?: number;
      language?: string;
    }>;
  };
  return (data.items ?? []).slice(0, maxResults).map(repo => ({
    title: `${repo.full_name ?? 'unknown'} (${repo.stargazers_count ?? 0}★${
      repo.language ? `, ${repo.language}` : ''
    })`,
    url: repo.html_url ?? '',
    snippet: (repo.description ?? '').trim().slice(0, 320),
    provider: 'github',
  }));
}

async function searchWikipedia(
  query: string,
  maxResults: number,
  signal: AbortSignal
): Promise<SearchHit[]> {
  const endpoint = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query
  )}&format=json&srlimit=${Math.min(maxResults, 10)}`;
  const resp = await fetch(endpoint, {
    headers: { 'User-Agent': 'research-digital-employee/0.1' },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Wikipedia HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as {
    query?: { search?: Array<{ title: string; snippet: string }> };
  };
  return (data.query?.search ?? []).slice(0, maxResults).map(item => ({
    title: item.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
    snippet: item.snippet.replace(/<[^>]+>/g, '').trim(),
    provider: 'wikipedia',
  }));
}

/**
 * Open-source / keyless search fallback chain:
 *   1. Self-hosted SearXNG (if SEARXNG_URL is configured)
 *   2. DuckDuckGo HTML (zero-config web search)
 *   3. GitHub Search API (primary when source === 'github', or fallback for technical queries)
 *   4. Wikipedia API (final open fallback)
 */
export async function runOpenSearch(options: {
  query: string;
  maxResults?: number;
  source?: 'auto' | 'web' | 'github';
  searxngUrl?: string;
  signal: AbortSignal;
}): Promise<SearchOutput> {
  const maxResults = Math.max(1, Math.min(options.maxResults ?? 6, 10));
  const warnings: string[] = [];

  if (options.source === 'github') {
    const hits = await searchGitHubRepos(options.query, maxResults, options.signal);
    return { query: options.query, provider: 'github', fallbackUsed: false, hits, warnings };
  }

  const attempts: Array<{ name: string; run: () => Promise<SearchHit[]> }> = [];
  if (options.searxngUrl) {
    const url = options.searxngUrl;
    attempts.push({
      name: 'searxng',
      run: () => searchSearXNG(options.query, maxResults, url, options.signal),
    });
  }
  attempts.push({
    name: 'duckduckgo',
    run: () => searchDuckDuckGoHtml(options.query, maxResults, options.signal),
  });
  attempts.push({
    name: 'github',
    run: () => searchGitHubRepos(options.query, maxResults, options.signal),
  });
  attempts.push({
    name: 'wikipedia',
    run: () => searchWikipedia(options.query, maxResults, options.signal),
  });

  for (let i = 0; i < attempts.length; i++) {
    const provider = attempts[i];
    try {
      const hits = await provider.run();
      if (hits.length > 0) {
        return {
          query: options.query,
          provider: provider.name,
          fallbackUsed: i > 0,
          hits,
          warnings,
        };
      }
      warnings.push(`${provider.name}: returned 0 results`);
    } catch (err) {
      warnings.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    query: options.query,
    provider: 'none',
    fallbackUsed: true,
    hits: [],
    warnings,
  };
}
