/**
 * web-search engine (12th SKU, s367-us — owner directive "build every potential
 * SKUs right now with top quality"). POST /api/x402/web-search
 *   Body: { "query": string 2..200 chars (required),
 *           "num": 3..10 (optional, default 6),
 *           "recency_days": 0|7|30|90|365 (optional, 0 = any age) }
 *
 * RAW ranked web results — the #1 demand lane of the entire x402 market
 * (42-48% of all paid calls are managed web search; Tavily alone holds 197
 * payers at ~$0.01-0.05/call — s366 market analysis). Deliberately NO LLM
 * synthesis and NO page reads: the product is exactly what the lane buys —
 * clean, machine-usable ranked results (url, title, snippet, host, date) in
 * milliseconds-to-seconds, priced at the market-median $0.01.
 *
 * HONESTY CONTRACT: results are the upstream search provider's ranking,
 * passed through sanitization only (no re-ranking, no filtering of opinions).
 * Zero results is a truthful, chargeable answer (the query matched nothing);
 * an upstream search FAILURE is a 502 and is never charged. Snippets are the
 * provider's excerpts — never edited or extended by us.
 */
import zaiHost from "@/lib/zai";
import { BriefEngineError, withTimeout } from "@/lib/research-brief";

export interface WebSearchInput {
  query: string;
  num: number;
  recencyDays: number;
}

export interface WebSearchResultItem {
  rank: number;
  url: string;
  title: string;
  snippet: string;
  host: string;
  date: string | null;
}

export interface WebSearchResult {
  ok: true;
  query: string;
  recency_days: number;
  count: number;
  results: WebSearchResultItem[];
  generated_at: string;
  disclosure: string;
}

/**
 * Engine-level error. Deliberately NOT a BriefEngineError subclass: the shared
 * class types `stage` as a closed union built for the research engines, while
 * this SKU's stages are its own ("search" | "timeout" | ...). Routes switch on
 * `stage === "timeout"` for the never-charged 504 mapping.
 */
export class WebSearchEngineError extends Error {
  constructor(
    public stage: "search" | "timeout",
    message: string,
  ) {
    super(message);
    this.name = "WebSearchEngineError";
  }
}

const SEARCH_TIMEOUT_MS = 20_000;

interface RawItem {
  url?: unknown;
  name?: unknown;
  snippet?: unknown;
  host_name?: unknown;
  date?: unknown;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function cleanDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const d = raw.trim();
  if (!d || /^n\/?a$/i.test(d)) return null;
  return d.slice(0, 40);
}

export async function generateWebSearch(
  input: WebSearchInput,
  deadline: number,
): Promise<WebSearchResult> {
  if (Date.now() > deadline) throw new WebSearchEngineError("timeout", "deadline before search");

  const zai = await zaiHost.create();
  const args =
    input.recencyDays > 0
      ? { query: input.query, num: input.num, recency_days: input.recencyDays }
      : { query: input.query, num: input.num };

  let raw: unknown;
  try {
    raw = await withTimeout(
      zai.functions.invoke("web_search" as never, args as never) as never,
      SEARCH_TIMEOUT_MS,
      "search",
    );
  } catch (e) {
    throw new WebSearchEngineError("search", `web_search failed: ${String(e).slice(0, 120)}`);
  }

  if (!Array.isArray(raw)) {
    throw new WebSearchEngineError("search", "unexpected search payload shape");
  }

  // Sanitize + rank-order pass-through. Dedup by URL, keep provider order.
  const seen = new Set<string>();
  const results: WebSearchResultItem[] = [];
  for (const item of raw as RawItem[]) {
    if (!item || typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) continue;
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    results.push({
      rank: results.length + 1,
      url: item.url,
      title: typeof item.name === "string" ? item.name.trim().slice(0, 300) : "",
      snippet: typeof item.snippet === "string" ? item.snippet.trim().slice(0, 600) : "",
      host: typeof item.host_name === "string" && item.host_name ? item.host_name.slice(0, 120) : hostOf(item.url),
      date: cleanDate(item.date),
    });
    if (results.length >= input.num) break;
  }

  return {
    ok: true,
    query: input.query,
    recency_days: input.recencyDays,
    count: results.length,
    results,
    generated_at: new Date().toISOString(),
    disclosure:
      "Ranked results of a live web search, returned in the upstream provider's ranking order (sanitized, URL-deduplicated; no re-ranking or opinion filtering by this service). Snippets are the provider's excerpts of the target pages, not full page text. count=0 means the query matched no results — that is a truthful answer, not an error.",
  };
}
