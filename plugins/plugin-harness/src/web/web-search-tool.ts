import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { fetchWithPinnedSsrfGuard } from '@elysia-ai/kernel'
import { z } from 'zod'
import { HARNESS_WEB_SEARCH_CAPABILITY } from '../capabilities.ts'
import {
  type HarnessWebSearchConfig,
  MAX_WEB_SEARCH_MAX_RESULTS,
  MIN_WEB_SEARCH_MAX_RESULTS,
} from '../config.ts'
import {
  createErrorResult,
  createTextResult,
  errorToToolResult,
  UTF8_ENCODING,
} from '../tool-helpers.ts'

const DEFAULT_FETCH_TIMEOUT_MS = 12_000
const MAX_RESPONSE_BYTES = 1_048_576
const DUCKDUCKGO_BASE_URL = 'https://duckduckgo.com'
const DUCKDUCKGO_LITE_URL = 'https://lite.duckduckgo.com/lite/'
const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
const BRAVE_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search'
const USER_AGENT_HEADER = 'Elysia-AI-Harness/0.1'
const UNTITLED_RESULT_LABEL = 'Untitled'
const DDG_LINK_PATTERN =
  /<a[^>]+class=['"][^'"]*result-link[^'"]*['"][^>]+href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi
const DDG_SNIPPET_PATTERN =
  /<td[^>]+class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/gi

/** Normalized web search hit returned by all search providers. */
export interface WebSearchHit {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

/** Input schema for `web_search`. */
export const WebSearchToolInputSchema = z
  .object({
    query: z.string().min(1).describe('Search query string'),
    maxResults: z
      .number()
      .int()
      .min(MIN_WEB_SEARCH_MAX_RESULTS)
      .max(MAX_WEB_SEARCH_MAX_RESULTS)
      .optional()
      .describe('Maximum number of results to return'),
  })
  .strict()

/** Parsed input for `web_search`. */
export type WebSearchToolInput = z.infer<typeof WebSearchToolInputSchema>

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)))
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
}

function unwrapDuckDuckGoRedirect(rawHref: string): string {
  try {
    const parsed = new URL(rawHref, DUCKDUCKGO_BASE_URL)
    const target = parsed.searchParams.get('uddg')
    return target !== null && target.length > 0 ? target : parsed.toString()
  } catch {
    return rawHref
  }
}

/** Parse DuckDuckGo Lite HTML result rows into normalized {@link WebSearchHit} items. */
export function parseDuckDuckGoLiteHtml(html: string, maxResults: number): readonly WebSearchHit[] {
  const hits: WebSearchHit[] = []
  const snippets = [...html.matchAll(DDG_SNIPPET_PATTERN)].map((match) =>
    stripHtmlTags(match[1] ?? ''),
  )

  let index = 0
  for (const match of html.matchAll(DDG_LINK_PATTERN)) {
    if (hits.length >= maxResults) break
    const href = match[1] ?? ''
    const title = stripHtmlTags(match[2] ?? '')
    if (href.length > 0 && title.length > 0) {
      hits.push({
        title,
        url: unwrapDuckDuckGoRedirect(decodeHtmlEntities(href)),
        snippet: snippets[index] ?? '',
      })
    }
    index += 1
  }
  return hits
}

interface RawSearchResultItem {
  readonly title?: string
  readonly url?: string
  readonly content?: string
  readonly description?: string
}

function requireNonEmptyConfigValue(value: string | undefined, errorMessage: string): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length === 0) {
    throw new Error(errorMessage)
  }
  return trimmed
}

function normalizeJsonSearchHits(
  items: readonly RawSearchResultItem[] | undefined,
  maxResults: number,
): readonly WebSearchHit[] {
  return (items ?? []).slice(0, maxResults).map((item) => ({
    title: item.title ?? item.url ?? UNTITLED_RESULT_LABEL,
    url: item.url ?? '',
    snippet: item.content ?? item.description ?? '',
  }))
}

async function fetchJsonWithSsrfGuard<TPayload>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST'
    readonly headers: Record<string, string>
    readonly body?: string
    readonly signal: AbortSignal
  },
): Promise<TPayload> {
  const response = await fetchWithPinnedSsrfGuard(url, {
    ...options,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
  })
  return JSON.parse(Buffer.from(response.body).toString(UTF8_ENCODING)) as TPayload
}

async function searchDuckDuckGo(
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<readonly WebSearchHit[]> {
  const body = `q=${encodeURIComponent(query)}`
  const response = await fetchWithPinnedSsrfGuard(DUCKDUCKGO_LITE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': USER_AGENT_HEADER,
    },
    body,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    truncateOnMaxBytes: true,
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    signal,
  })
  const html = Buffer.from(response.body).toString(UTF8_ENCODING)
  return parseDuckDuckGoLiteHtml(html, maxResults)
}

async function searchSearxng(
  config: HarnessWebSearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<readonly WebSearchHit[]> {
  const rawEndpoint = requireNonEmptyConfigValue(
    config.endpointUrl,
    'SearXNG provider requires `webSearch.endpointUrl` to be configured.',
  )
  const baseUrl = rawEndpoint.replace(/\/+$/, '')
  const url = `${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`
  const payload = await fetchJsonWithSsrfGuard<{
    readonly results?: readonly RawSearchResultItem[]
  }>(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal,
  })
  return normalizeJsonSearchHits(payload.results, maxResults)
}

async function searchTavily(
  config: HarnessWebSearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<readonly WebSearchHit[]> {
  const apiKey = requireNonEmptyConfigValue(
    config.apiKey,
    'Tavily provider requires `webSearch.apiKey` to be configured.',
  )
  const endpoint = config.endpointUrl?.trim() || TAVILY_SEARCH_URL
  const payload = await fetchJsonWithSsrfGuard<{
    readonly results?: readonly RawSearchResultItem[]
  }>(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
    }),
    signal,
  })
  return normalizeJsonSearchHits(payload.results, maxResults)
}

async function searchBrave(
  config: HarnessWebSearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<readonly WebSearchHit[]> {
  const apiKey = requireNonEmptyConfigValue(
    config.apiKey,
    'Brave provider requires `webSearch.apiKey` to be configured.',
  )
  const endpoint = config.endpointUrl?.trim() || BRAVE_SEARCH_URL
  const url = `${endpoint}?q=${encodeURIComponent(query)}&count=${String(maxResults)}`
  const payload = await fetchJsonWithSsrfGuard<{
    readonly web?: { readonly results?: readonly RawSearchResultItem[] }
  }>(url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'x-subscription-token': apiKey,
    },
    signal,
  })
  return normalizeJsonSearchHits(payload.web?.results, maxResults)
}

function dispatchProviderSearch(
  config: HarnessWebSearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<readonly WebSearchHit[]> {
  switch (config.provider) {
    case 'searxng':
      return searchSearxng(config, query, maxResults, signal)
    case 'tavily':
      return searchTavily(config, query, maxResults, signal)
    case 'brave':
      return searchBrave(config, query, maxResults, signal)
    case 'duckduckgo':
      return searchDuckDuckGo(query, maxResults, signal)
  }
}

/**
 * Create the `web_search` harness tool backed by DuckDuckGo Lite, SearXNG, Tavily, or Brave
 * with pinned SSRF public-URL enforcement and timeout aborts.
 */
export function createWebSearchTool(config: HarnessWebSearchConfig): ToolEntry<WebSearchToolInput> {
  return {
    name: 'web_search',
    description: `Search the public web using the configured "${config.provider}" backend.`,
    inputSchema: WebSearchToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_WEB_SEARCH_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `web_search` to look up up-to-date documentation, API references, or error messages. Summarize findings accurately and cite returned URLs.',
    tags: ['harness', 'web', 'search'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      try {
        const maxResults = input.maxResults ?? config.maxResults
        const hits = await dispatchProviderSearch(config, input.query, maxResults, ctx.signal)

        if (hits.length === 0) {
          return createTextResult(`No web results found for "${input.query}".`, {
            kind: 'web_search_results',
            provider: config.provider,
            query: input.query,
            results: [],
          })
        }

        const formatted = hits.map((hit, idx) => {
          const snippetLine = hit.snippet.length > 0 ? `\n   ${hit.snippet}` : ''
          return `${String(idx + 1)}. ${hit.title}\n   ${hit.url}${snippetLine}`
        })
        return createTextResult(formatted.join('\n\n'), {
          kind: 'web_search_results',
          provider: config.provider,
          query: input.query,
          results: hits,
        })
      } catch (error: unknown) {
        if (ctx.signal.aborted) {
          return createErrorResult(
            ToolErrorCode.ABORTED,
            `Web search aborted for "${input.query}".`,
          )
        }
        return errorToToolResult(error)
      }
    },
  }
}
