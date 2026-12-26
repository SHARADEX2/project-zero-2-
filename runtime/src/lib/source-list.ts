/**
 * Source-List engine (s347-user-session — fifth x402 SKU, user-directed x402 growth).
 *
 * Product: topic in → ranked list of live sources out. ONE web search, deterministic
 * relevance ranking (same selector as the briefs), NO LLM call, NO page reads:
 * the fastest and most mechanically honest SKU in the catalog — snippet text comes
 * straight from the search index, so nothing can be hallucinated at this tier.
 *
 * Buyer use case: agents that want to do their own reading and only need a fresh,
 * de-duplicated, relevance-ranked reading list (feeds RAG pipelines, source
 * discovery, citation hunting). Priced at $0.02 — between quick-brief and
 * research-brief.
 */
import zaiHost from "@/lib/zai";
import {
  BriefEngineError,
  isRedirectWrapper,
  relevanceTerms,
  selectSources,
  withTimeout,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";

export { BriefEngineError };

export interface SourceListInput {
  topic: string;
  recencyDays: number; // 0 | 7 | 30 | 90 | 365
  maxSources: number; // 5..12
}

export interface RankedSource {
  rank: number;
  url: string;
  title: string;
  date: string | null;
  host: string;
  snippet: string;
}

export interface SourceListResult {
  ok: true;
  topic: string;
  count: number;
  sources: RankedSource[];
  how_ranked: string;
  caveats: string;
  generated_at: string;
  disclosure: string;
}

/* ------------------------------------------------------------------ config */

const SEARCH_NUM = 12;
const SEARCH_TIMEOUT_MS = 12_000;
const MIN_SOURCES = 5;
const MAX_SOURCES = 12;
const SNIPPET_CHARS = 400;

/* ----------------------------------------------------------------- engine */

/**
 * Generate a ranked source list. `deadline` is an epoch-ms timestamp (the route
 * computes it from its total budget); the search is the only slow phase.
 */
export async function generateSourceList(
  input: SourceListInput,
  deadline: number,
): Promise<SourceListResult> {
  if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before search");
  const zai: ZaiClient = await zaiHost.create();

  const args =
    input.recencyDays > 0
      ? { query: input.topic, num: SEARCH_NUM, recency_days: input.recencyDays }
      : { query: input.topic, num: SEARCH_NUM };
  let items: SearchItem[];
  try {
    const res = (await withTimeout(
      zai.functions.invoke("web_search" as never, args as never) as never,
      SEARCH_TIMEOUT_MS,
      "search",
    )) as unknown as SearchItem[];
    items = Array.isArray(res)
      ? res.filter((r) => r && typeof r.url === "string" && /^https?:\/\//i.test(r.url))
      : [];
    if (items.length === 0) throw new BriefEngineError("search", "no search results");
  } catch (e) {
    if (e instanceof BriefEngineError) throw e;
    throw new BriefEngineError("search", "search upstream failed");
  }

  const maxSources = Math.min(Math.max(input.maxSources, MIN_SOURCES), MAX_SOURCES);
  // The URL is the product at this tier: drop redirect-wrapper results
  // (google.com/goto?...) whenever enough clean URLs exist to fill the list.
  const clean = items.filter((it) => !isRedirectWrapper(it.url));
  const pool = clean.length >= maxSources ? clean : items;
  const terms = relevanceTerms(input.topic);
  const selected = selectSources(pool, maxSources, terms);
  if (selected.length < 3) {
    throw new BriefEngineError("insufficient_sources", `only ${selected.length} selectable source(s)`);
  }

  const generated_at = new Date().toISOString();
  const sources: RankedSource[] = selected.map((s, i) => {
    let host = "";
    try {
      host = new URL(s.url).host.toLowerCase();
    } catch {
      host = "";
    }
    return {
      rank: i + 1,
      url: s.url,
      title: (s.name || "").slice(0, 200),
      date: s.date && s.date !== "N/A" ? s.date : null,
      host,
      snippet: (s.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS),
    };
  });

  const hosts = new Set(sources.map((s) => s.host).filter(Boolean));
  return {
    ok: true,
    topic: input.topic,
    count: sources.length,
    sources,
    how_ranked:
      "One live web search, then deterministic ranking: relevance-term overlap, host diversity (same-host results de-prioritized), and result position — the same selector the Research Brief engine uses to pick what it reads. No LLM is involved at this tier.",
    caveats: `Snippets are search-index extracts, not full-page reads (${sources.length} results across ${hosts.size} distinct hosts). Use the Research Brief for full-page synthesis.`,
    generated_at,
    disclosure:
      "List generated from live web-search results at generation time. Titles, URLs, dates and snippets come directly from the search index — nothing at this tier is model-generated.",
  };
}
