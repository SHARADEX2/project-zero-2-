/**
 * Research Brief engine (OPP-014 flagship, NA-12).
 *
 * Composes the three free platform rails — web_search, page_reader, LLM — into one
 * product: topic in → cited structured brief out. All network work runs with hard
 * per-phase timeouts and an overall deadline so a paid request can never hang.
 *
 * Honesty rules baked in:
 *  - Every key finding carries the URL of the source it came from.
 *  - The synthesis LLM may ONLY use the extracted source texts (no free-form
 *    hallucination channel); if sources are thin, confidence is reported LOW.
 *  - On any upstream failure the engine throws — the route returns >=400 and the
 *    x402 middleware never settles (buyer is never charged for a failed answer).
 *
 * z-ai-web-dev-sdk is used server-side only (never imported into client code).
 */
import zaiHost from "@/lib/zai";

export interface ResearchBriefInput {
  topic: string;
  focus?: string;
  maxSources: number; // 3..6
  recencyDays: number; // 0 | 7 | 30 | 90 | 365
}

export interface BriefSource {
  url: string;
  title: string;
  date: string | null;
  retrieved_at: string;
}

export interface BriefFinding {
  point: string;
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface ResearchBriefResult {
  ok: true;
  topic: string;
  summary: string;
  key_findings: BriefFinding[];
  sources: BriefSource[];
  confidence: "high" | "medium" | "low";
  caveats: string;
  generated_at: string;
  disclosure: string;
}

export class BriefEngineError extends Error {
  constructor(
    public stage: "search" | "read" | "synthesize" | "timeout" | "insufficient_sources",
    message: string,
  ) {
    super(message);
    this.name = "BriefEngineError";
  }
}

/* ------------------------------------------------------------------ config */

const SEARCH_NUM = 10; // results requested per query
const SEARCH_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 60_000;
const PER_SOURCE_TEXT_CHARS = 5_000;
const MIN_SOURCES = 2;

/** Low-value hosts ranked down (not banned — occasionally useful). */
const LOW_VALUE_HOSTS = new Set([
  "youtube.com", "www.youtube.com", "x.com", "twitter.com", "facebook.com",
  "instagram.com", "tiktok.com", "pinterest.com", "quora.com",
]);

/** Stopwords stripped before computing query-relevance terms. */
const STOPWORDS = new Set([
  "the", "a", "an", "of", "and", "or", "to", "in", "for", "by", "with", "on",
  "at", "is", "are", "was", "were", "be", "what", "how", "why", "when", "which",
  "current", "state", "latest", "about", "overview", "vs", "versus", "best",
  "guide", "explained", "analysis", "using", "use", "does", "do", "did", "from",
]);

/** Distinctive query terms for relevance scoring. */
export function relevanceTerms(...texts: string[]): string[] {
  const terms = new Set<string>();
  for (const t of texts) {
    for (const w of t.toLowerCase().split(/[^a-z0-9]+/)) {
      if (w.length >= 3 && !STOPWORDS.has(w)) terms.add(w);
    }
  }
  return [...terms];
}

/* ------------------------------------------------------------- small utils */

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout:${label}`)), ms)),
  ]);
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** True when the URL is a search-backend redirect wrapper (google.com/goto|/url|/imgres)
 *  rather than a direct page URL — reconstructed post-recovery (s367+ refactor). */
export function isRedirectWrapper(u: string): boolean {
  try {
    const p = new URL(u);
    if (p.protocol !== "http:" && p.protocol !== "https:") return true;
    if (
      (p.host === "www.google.com" || p.host === "google.com") &&
      (p.pathname === "/goto" || p.pathname === "/url" || p.pathname === "/imgres")
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export interface SearchItem {
  url: string;
  name: string;
  snippet: string;
  host_name?: string;
  date?: string;
}

/* ---------------------------------------------------------------- search */

export type ZaiClient = Awaited<ReturnType<typeof zaiHost.create>>;

async function runSearches(input: ResearchBriefInput, zai: ZaiClient, deadline: number): Promise<SearchItem[]> {
  const queries = [input.topic];
  if (input.focus && input.focus.trim()) {
    queries.push(`${input.topic} ${input.focus.trim()}`);
  } else {
    queries.push(`${input.topic} analysis`);
  }

  const searchArgs = (q: string) =>
    input.recencyDays > 0
      ? { query: q, num: SEARCH_NUM, recency_days: input.recencyDays }
      : { query: q, num: SEARCH_NUM };

  const all: SearchItem[] = [];
  for (const q of queries) {
    if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before search");
    try {
      const res = (await withTimeout(
        zai.functions.invoke("web_search" as never, searchArgs(q) as never) as never,
        SEARCH_TIMEOUT_MS,
        "search",
      )) as unknown as SearchItem[];
      if (Array.isArray(res)) all.push(...res.filter((r) => r && typeof r.url === "string"));
    } catch {
      // one failed query is survivable if the other returned results
    }
  }
  if (all.length === 0) throw new BriefEngineError("search", "no search results from any query");
  return all;
}

/**
 * Exported for sibling engines (fact-check SKU, x402-growth s348): the generic
 * dual-query web search phase. Only reads topic/focus/recencyDays off the input.
 */
export async function runWebSearches(
  input: Pick<ResearchBriefInput, "topic" | "focus" | "recencyDays">,
  zai: ZaiClient,
  deadline: number,
): Promise<SearchItem[]> {
  return runSearches(input as ResearchBriefInput, zai, deadline);
}

/* -------------------------------------------------------- source selection */

export function selectSources(items: SearchItem[], maxSources: number, terms: string[]): SearchItem[] {
  const seenUrl = new Set<string>();
  const seenHost = new Map<string, number>();
  const scored: { item: SearchItem; score: number }[] = [];

  for (const it of items) {
    if (!/^https?:\/\//i.test(it.url)) continue;
    const host = it.host_name || hostOf(it.url);
    if (!host) continue;
    if (seenUrl.has(it.url)) continue;
    seenUrl.add(it.url);

    let score = 0;

    // Query relevance: overlap of distinctive topic terms with title+snippet+url.
    const blob = `${it.name} ${it.snippet} ${it.url}`.toLowerCase();
    let matches = 0;
    for (const term of terms) if (blob.includes(term)) matches += 1;
    score += matches * 2; // relevance dominates: irrelevant pages never outrank

    const hostCount = seenHost.get(host) ?? 0;
    seenHost.set(host, hostCount + 1);
    if (hostCount === 0) score += 1; // host diversity (secondary)
    if (LOW_VALUE_HOSTS.has(host)) score -= 4;
    if (it.date && it.date !== "N/A") score += 1;

    // Homepages/landing pages carry little article text.
    try {
      const path = new URL(it.url).pathname.replace(/\/$/, "");
      if (path.length <= 1) score -= 2;
    } catch {
      /* unreachable */
    }

    scored.push({ item: it, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSources).map((s) => s.item);
}

/* ------------------------------------------------------------------ read */

interface ReadSource extends BriefSource {
  text: string;
  content_type: "page" | "snippet";
}

export interface FactSource extends BriefSource {
  text: string;
  content_type: "page" | "snippet";
}

/**
 * Exported for sibling engines (fact-check SKU, x402-growth s348): reads full pages
 * at concurrency 2 with snippet fallback, identical honesty labeling to the flagship.
 */
export async function readPages(selected: SearchItem[], deadline: number): Promise<FactSource[]> {
  return readSources(selected, deadline) as Promise<FactSource[]>;
}

async function readSources(selected: SearchItem[], deadline: number): Promise<ReadSource[]> {
  const zai = await zaiHost.create();
  const out: ReadSource[] = [];

  // Read at concurrency 2; on reader failure or thin text, fall back to the
  // search-result snippet (honestly labeled) so a paid brief never dies on a
  // flaky upstream reader. Snippets are real extracted content, just short.
  for (let i = 0; i < selected.length; i += 2) {
    const batch = selected.slice(i, i + 2);
    const results = await Promise.allSettled(
      batch.map(async (it): Promise<ReadSource> => {
        const retrieved_at = new Date().toISOString();
        const date = it.date && it.date !== "N/A" ? it.date : null;
        const base = {
          url: it.url,
          title: (it.name || "").slice(0, 200),
          date,
          retrieved_at,
        };
        if (Date.now() > deadline) throw new Error("deadline");
        try {
          const res = (await withTimeout(
            zai.functions.invoke("page_reader" as never, { url: it.url } as never) as never,
            READ_TIMEOUT_MS,
            "read",
          )) as unknown as {
            data?: { title?: string; html?: string; publishedTime?: string };
          };
          const text = htmlToText(res?.data?.html ?? "").slice(0, PER_SOURCE_TEXT_CHARS);
          if (text.length >= 200) {
            return {
              ...base,
              title: (res?.data?.title || it.name || "").slice(0, 200),
              date: date ?? (res?.data?.publishedTime ?? null),
              text,
              content_type: "page",
            };
          }
        } catch {
          /* fall through to snippet */
        }
        const snippet = `${it.name}. ${it.snippet ?? ""}`.replace(/\s+/g, " ").trim();
        if (snippet.length < 40) throw new Error("no usable content");
        return {
          ...base,
          text: `Search-result snippet: ${snippet}`.slice(0, 1500),
          content_type: "snippet",
        };
      }),
    );
    for (const r of results) {
      if (r.status === "fulfilled") out.push(r.value);
    }
    if (out.length >= MIN_SOURCES && Date.now() > deadline) break;
  }

  if (out.length < MIN_SOURCES) {
    throw new BriefEngineError("insufficient_sources", `only ${out.length} usable source(s)`);
  }
  return out;
}

/* ------------------------------------------------------------- synthesize */

interface SynthesisShape {
  summary?: unknown;
  key_findings?: unknown;
  confidence?: unknown;
  caveats?: unknown;
}

function validateSynthesis(raw: string, sources: ReadSource[]): {
  summary: string;
  findings: BriefFinding[];
  confidence: "high" | "medium" | "low";
  caveats: string;
} | { error: string } {
  let parsed: SynthesisShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as SynthesisShape;
  } catch {
    return { error: "not_json" };
  }
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 1200) : "";
  if (!summary) return { error: "missing_summary" };

  const conf = parsed.confidence;
  const confidence: "high" | "medium" | "low" =
    conf === "high" || conf === "medium" || conf === "low" ? conf : "low";

  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 500) : "";

  if (!Array.isArray(parsed.key_findings) || parsed.key_findings.length < 3) {
    return { error: "missing_findings" };
  }
  const findings: BriefFinding[] = [];
  for (const kf of parsed.key_findings.slice(0, 8)) {
    const f = kf as { point?: unknown; source_index?: unknown };
    const point = typeof f?.point === "string" ? f.point.trim().slice(0, 600) : "";
    const idx = typeof f?.source_index === "number" ? Math.floor(f.source_index) : -1;
    if (!point || idx < 0 || idx >= sources.length) continue;
    findings.push({
      point,
      source_url: sources[idx].url,
      source_title: sources[idx].title,
      source_date: sources[idx].date,
    });
  }
  if (findings.length < 3) return { error: "findings_failed_validation" };

  return { summary, findings, confidence, caveats };
}

const SYSTEM_PROMPT = `You are a research-brief synthesizer for AI agents. You receive numbered web sources (title, url, date, content_type, extracted text) and a research request. Produce ONLY a JSON object with this exact shape:
{"summary": "<=120 words, plain text, directly answering the request",
 "key_findings": [{"point": "<=40 words, one concrete fact/insight FROM THE SOURCES", "source_index": <0-based index into the numbered sources>}],
 "confidence": "high" | "medium" | "low",
 "caveats": "<=50 words: gaps, contradictions, staleness"}
Rules: 3-6 key_findings. Every point MUST be supported by the cited source text — never invent facts. Sources with content_type "snippet" are short search-result extracts: use them, but weight them less than full pages. If sources are thin, off-topic, or contradictory, say so in caveats and lower confidence. Output the JSON object only — no markdown fences, no commentary.`;

async function synthesize(
  input: ResearchBriefInput,
  sources: ReadSource[],
  deadline: number,
): Promise<{ summary: string; findings: BriefFinding[]; confidence: "high" | "medium" | "low"; caveats: string }> {
  const zai = await zaiHost.create();
  const sourcesBlock = sources
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");

  const userPrompt = `Research request topic: ${input.topic}${
    input.focus ? `\nFocus/angle: ${input.focus}` : ""
  }\n\nSOURCES:\n${sourcesBlock}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: attempt === 1 ? userPrompt : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or missing fields). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateSynthesis(raw, sources);
    if (!("error" in validated)) return validated;
  }
  throw new BriefEngineError("synthesize", "could not produce valid JSON after 2 attempts");
}

/* -------------------------------------------------------------- public API */

/**
 * Generate a research brief. `deadline` is an epoch-ms timestamp the engine
 * respects between phases (the route computes it from its total budget).
 */
export async function generateResearchBrief(
  input: ResearchBriefInput,
  deadline: number,
): Promise<ResearchBriefResult> {
  const zai = await zaiHost.create();

  const searchResults = await runSearches(input, zai, deadline);
  const terms = relevanceTerms(input.topic, input.focus ?? "");
  const selected = selectSources(searchResults, input.maxSources, terms);
  if (selected.length < MIN_SOURCES) {
    throw new BriefEngineError("insufficient_sources", "fewer than 2 selectable sources");
  }

  const read = await readSources(selected, deadline);
  const synth = await synthesize(input, read, deadline);

  return {
    ok: true,
    topic: input.topic,
    summary: synth.summary,
    key_findings: synth.findings,
    sources: read.map(({ text: _text, ...meta }) => meta),
    confidence: synth.confidence,
    caveats: synth.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI-synthesized from live web sources retrieved at generation time; each key finding cites its source URL. Sources labeled content_type=snippet are search-result extracts (full page read unavailable). Verify critical facts independently.",
  };
}
