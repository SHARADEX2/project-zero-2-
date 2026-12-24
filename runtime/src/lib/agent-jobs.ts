/**
 * Agent Jobs engine toolkit — SKUs 5-10 (x402-growth s352; owner directive
 * "increase to 10 from 4" + "upgrade the new SKUs to perform better").
 *
 * Six job-shaped SKUs composed from the same three free platform rails the
 * flagship uses (web_search, page_reader, LLM via z-ai-web-dev-sdk, server-side
 * only). All engines share one hardened LLM-JSON loop (askJson: 2 attempts,
 * strict validation, deadline discipline) and reuse the flagship's proven
 * search/select/read helpers from @/lib/research-brief.
 *
 *   5. url-summary    $0.01 — distill ONE buyer-provided URL (no search step)
 *   6. price-check    $0.01 — live asset price from web sources, cross-source
 *                             median + agreement + 60s result cache (disclosed)
 *   7. code-review    $0.02 — pure-LLM review of a code snippet (no web, fast)
 *   8. sentiment-scan $0.02 — stance-classified live-web sentiment for a topic
 *   9. data-extract   $0.03 — page -> structured JSON fields w/ verbatim evidence
 *  10. compare        $0.04 — head-to-head option comparison from live sources
 *
 * Honesty rules (same contract as the flagship engines):
 *  - Every claim-carrying output cites the source URL it came from; data-extract
 *    evidence excerpts are verified against the page text (non-verbatim excerpts
 *    are confidence-downgraded, never silently trusted).
 *  - Sentiment/price aggregates are engine-computed from per-source data, not
 *    LLM-asserted.
 *  - On any upstream failure the engine throws — the route returns >=400 and the
 *    x402 middleware never settles (buyer never charged for a failed answer).
 *  - Every paid response carries `catalog_url` cross-selling the /llms.txt
 *    catalog (s352 sales-growth measure) and a plain-language disclosure.
 */
import zaiHost from "@/lib/zai";
import {
  BriefEngineError,
  readPages,
  relevanceTerms,
  runWebSearches,
  selectSources,
  withTimeout,
  type FactSource,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";
import { X402_CATALOG_URL } from "@/lib/x402-server";

/* Re-exported for the s367+ SKU routes (url-summary, sentiment-scan,
 * price-check, code-review, compare) that import BriefEngineError from this
 * module — recovery gap fixed 2026-12-05; canonical definition lives in
 * @/lib/research-brief. */
export { BriefEngineError };

/* ------------------------------------------------------- shared LLM-JSON loop */

type Validated<T> = T | { error: string };

function isErr<T>(v: Validated<T>): v is { error: string } {
  return typeof v === "object" && v !== null && "error" in v;
}

function stripFences(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
}

/**
 * askJson — the hardened synthesis loop shared by all six engines: up to 2 LLM
 * attempts, each validated by a SKU-specific validator; hard timeout per attempt
 * plus an overall deadline respected between phases.
 */
async function askJson<T>(
  zai: ZaiClient,
  system: string,
  user: string,
  validate: (candidate: unknown) => Validated<T>,
  deadline: number,
  timeoutMs = 45_000,
): Promise<T> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: system },
          {
            role: "user",
            content:
              attempt === 1
                ? user
                : `${user}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or failed validation). Reply with the JSON object ONLY, exactly per the stated shape.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      timeoutMs,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    let candidate: unknown;
    try {
      candidate = JSON.parse(stripFences(raw));
    } catch {
      continue;
    }
    const v = validate(candidate);
    if (!isErr(v)) return v;
  }
  throw new BriefEngineError("synthesize", "could not produce valid JSON after 2 attempts");
}

function str(x: unknown, max: number): string {
  return typeof x === "string" ? x.trim().slice(0, max) : "";
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

/* ---------------------------------------------------------- page reading util */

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

export interface SinglePage {
  url: string;
  title: string;
  date: string | null;
  text: string;
}

/**
 * Read ONE buyer-provided URL with a per-SKU text budget (readPages caps at the
 * flagship's 5k chars; data-extract wants more, url-summary varies by detail).
 * Throws BriefEngineError("read") on thin/unreadable pages — route returns 502,
 * buyer not charged.
 */
async function readOnePage(
  zai: ZaiClient,
  url: string,
  budgetChars: number,
  deadline: number,
): Promise<SinglePage> {
  if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before read");
  const res = (await withTimeout(
    zai.functions.invoke("page_reader" as never, { url } as never) as never,
    30_000,
    "read",
  )) as unknown as { data?: { title?: string; html?: string; publishedTime?: string } };
  const text = htmlToText(res?.data?.html ?? "").slice(0, budgetChars);
  if (text.length < 200) throw new BriefEngineError("read", "page too thin or unreadable");
  return {
    url,
    title: str(res?.data?.title, 200) || url,
    date: str(res?.data?.publishedTime, 40) || null,
    text,
  };
}

/* ====================================================== 5. url-summary ($0.01) */

export interface UrlSummaryInput {
  url: string;
  detail: "brief" | "standard" | "detailed";
  maxPoints: number; // 3..8
}

export interface UrlSummaryResult {
  ok: true;
  url: string;
  title: string;
  detail: "brief" | "standard" | "detailed";
  summary: string;
  key_points: Array<{ point: string; section_hint: string }>;
  source_word_count: number;
  source_published: string | null;
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

const URLSUM_BUDGET: Record<UrlSummaryInput["detail"], number> = {
  brief: 5_000,
  standard: 9_000,
  detailed: 15_000,
};

const URLSUM_SYSTEM = `You are a page-summarizer for AI agents. You receive ONE web page (title, url, date, full text) and a detail level. Produce ONLY a JSON object with this exact shape:
{"summary": "brief: <=60 words; standard: <=120 words; detailed: <=200 words — plain text, capturing what this page is and says",
 "key_points": [{"point": "<=35 words, one concrete fact FROM THE PAGE TEXT", "section_hint": "<=10 words naming where in the page (e.g. 'pricing section')"}]}
Rules: 3-8 key_points (respect max_points). Every point MUST be supported by the page text — never invent facts, numbers, or quotes. If the page is thin or mostly navigation, say so in the summary. Output the JSON object only — no markdown fences, no commentary.`;

export async function generateUrlSummary(
  input: UrlSummaryInput,
  deadline: number,
): Promise<UrlSummaryResult> {
  const zai = await zaiHost.create();
  const page = await readOnePage(zai, input.url, URLSUM_BUDGET[input.detail], deadline);

  const user = `Detail level: ${input.detail} (max ${input.maxPoints} key points)\nURL: ${page.url}\nTITLE: ${page.title}\nDATE: ${page.date ?? "unknown"}\n\nPAGE TEXT:\n${page.text}`;

  const validated = await askJson(
    zai,
    URLSUM_SYSTEM,
    user,
    (c): Validated<{ summary: string; points: Array<{ point: string; section_hint: string }> }> => {
      const o = c as { summary?: unknown; key_points?: unknown };
      const summary = str(o.summary, input.detail === "brief" ? 700 : input.detail === "standard" ? 1400 : 2200);
      if (!summary) return { error: "missing_summary" };
      if (!Array.isArray(o.key_points) || o.key_points.length < 3) return { error: "missing_points" };
      const points: Array<{ point: string; section_hint: string }> = [];
      for (const kp of o.key_points.slice(0, input.maxPoints)) {
        const p = kp as { point?: unknown; section_hint?: unknown };
        const point = str(p?.point, 400);
        const hint = str(p?.section_hint, 120);
        if (point) points.push({ point, section_hint: hint || "page body" });
      }
      if (points.length < 3) return { error: "points_failed_validation" };
      return { summary, points };
    },
    deadline,
  );

  return {
    ok: true,
    url: input.url,
    title: page.title,
    detail: input.detail,
    summary: validated.summary,
    key_points: validated.points,
    source_word_count: page.text.split(/\s+/).length,
    source_published: page.date,
    generated_at: new Date().toISOString(),
    disclosure: `AI summary of the single page at ${input.url}, read live at generation time; key points reference page sections (section_hint). Detail level: ${input.detail}. Verify critical facts against the source page.`,
    catalog_url: X402_CATALOG_URL,
  };
}

/* ===================================================== 6. price-check ($0.01) */

export interface PriceCheckInput {
  asset: string; // e.g. "BTC", "ethereum", "CBQQ"
  quote: string; // "USD" (only supported quote for now)
}

export interface PriceCheckResult {
  ok: true;
  asset: string;
  quote: string;
  price: number;
  price_range: [number, number];
  agreement: "tight" | "loose" | "divergent";
  change_24h_pct: number | null;
  mentions: Array<{
    price: number;
    as_of: string | null;
    source_url: string;
    source_title: string;
  }>;
  cache: { hit: boolean; age_seconds: number };
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

/** 60s result cache — repeat buyers get instant responses; status is disclosed. */
const PRICE_CACHE_TTL_MS = 60_000;
const PRICE_CACHE = new Map<string, { expires: number; result: Omit<PriceCheckResult, "cache"> }>();

const PRICE_SYSTEM = `You are a price-extraction engine for AI agents. You receive numbered live web-search results (title, url, date, snippet) about one asset's current price. Produce ONLY a JSON object with this exact shape:
{"mentions": [{"source_index": <0-based index>, "price": <number, plain units in the quote currency>, "as_of": "<date visible in the result, or null>", "change_24h_pct": <number or null>}],
 "market_context": "<=40 words: market cap rank, notable 24h move context, ONLY if visible in snippets; else empty string"}
Rules: extract ONLY prices that are actually visible in the snippet text — never compute or guess. Ignore historical prices (e.g. yearly-high lists) unless clearly labeled current. Prefer the most recent mentions. Output the JSON object only.`;

export async function generatePriceCheck(
  input: PriceCheckInput,
  deadline: number,
): Promise<PriceCheckResult> {
  const key = `${input.asset.trim().toUpperCase()}|${input.quote}`;
  const cached = PRICE_CACHE.get(key);
  if (cached && cached.expires > Date.now()) {
    return {
      ...cached.result,
      cache: { hit: true, age_seconds: Math.round((PRICE_CACHE_TTL_MS - (cached.expires - Date.now())) / 1000) },
    };
  }

  const zai = await zaiHost.create();
  const items = await runWebSearches(
    { topic: `${input.asset} price`, focus: `current price in ${input.quote}`, recencyDays: 7 },
    zai,
    deadline,
  );
  const capped = items.slice(0, 10);

  const user = `Asset: ${input.asset} · Quote: ${input.quote}\n\nSEARCH RESULTS:\n${capped
    .map((r, i) => `[${i}] ${r.name}\nURL: ${r.url}\nDATE: ${r.date ?? "unknown"}\nSNIPPET: ${r.snippet}`)
    .join("\n\n")}`;

  const validated = await askJson(
    zai,
    PRICE_SYSTEM,
    user,
    (c): Validated<{
      mentions: Array<{ idx: number; price: number; as_of: string | null; change: number | null }>;
      context: string;
    }> => {
      const o = c as { mentions?: unknown; market_context?: unknown };
      if (!Array.isArray(o.mentions) || o.mentions.length < 2) return { error: "missing_mentions" };
      const mentions: Array<{ idx: number; price: number; as_of: string | null; change: number | null }> = [];
      for (const m of o.mentions) {
        const mm = m as { source_index?: unknown; price?: unknown; as_of?: unknown; change_24h_pct?: unknown };
        const idx = typeof mm.source_index === "number" ? Math.floor(mm.source_index) : -1;
        const price = num(mm.price);
        if (idx < 0 || idx >= capped.length || price === null || price <= 0) continue;
        mentions.push({
          idx,
          price,
          as_of: str(mm.as_of, 40) || null,
          change: num(mm.change_24h_pct),
        });
      }
      if (mentions.length < 2) return { error: "mentions_failed_validation" };
      return { mentions, context: str(o.market_context, 400) };
    },
    deadline,
  );

  /* Engine-computed aggregate: median with outlier rejection (never LLM-asserted). */
  let prices = validated.mentions.map((m) => m.price).sort((a, b) => a - b);
  const mid = prices[Math.floor(prices.length / 2)];
  prices = prices.filter((p) => p >= mid * 0.5 && p <= mid * 2);
  if (prices.length === 0) throw new BriefEngineError("synthesize", "no plausible price mentions survived filtering");
  const price = prices[Math.floor(prices.length / 2)];
  const low = prices[0];
  const high = prices[prices.length - 1];
  const spread = (high - low) / price;
  const agreement: PriceCheckResult["agreement"] = spread <= 0.05 ? "tight" : spread <= 0.15 ? "loose" : "divergent";
  const changes = validated.mentions.map((m) => m.change).filter((c): c is number => c !== null);
  const change = changes.length ? changes[Math.floor(changes.length / 2)] : null;

  const result: Omit<PriceCheckResult, "cache"> = {
    ok: true,
    asset: input.asset.trim().toUpperCase(),
    quote: input.quote,
    price,
    price_range: [low, high],
    agreement,
    change_24h_pct: change,
    mentions: validated.mentions.map((m) => ({
      price: m.price,
      as_of: m.as_of,
      source_url: capped[m.idx].url,
      source_title: str(capped[m.idx].name, 200),
    })),
    generated_at: new Date().toISOString(),
    disclosure:
      "Indicative price aggregated from live web-search mentions (median of cross-checked sources; spread and per-source figures included). Not an exchange feed — verify on a live exchange before trading. Result may be served from a disclosed <=60s cache.",
    catalog_url: X402_CATALOG_URL,
  };

  if (PRICE_CACHE.size > 200) PRICE_CACHE.clear();
  PRICE_CACHE.set(key, { expires: Date.now() + PRICE_CACHE_TTL_MS, result });
  return { ...result, cache: { hit: false, age_seconds: 0 } };
}

/* ==================================================== 7. code-review ($0.02) */

export interface CodeReviewInput {
  language: string;
  code: string;
  focus: "all" | "security" | "bugs" | "performance";
}

export interface CodeReviewFinding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  category: "security" | "bug" | "performance" | "style" | "maintainability";
  line_hint: string;
  issue: string;
  suggestion: string;
}

export interface CodeReviewResult {
  ok: true;
  language: string;
  focus: CodeReviewInput["focus"];
  findings: CodeReviewFinding[];
  overall_assessment: string;
  risk_level: "high" | "medium" | "low";
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
const CATEGORIES = new Set(["security", "bug", "performance", "style", "maintainability"]);

const CODE_SYSTEM = `You are a senior code reviewer for AI agents. You receive a code snippet, its language, and a review focus. Produce ONLY a JSON object with this exact shape:
{"findings": [{"severity": "critical"|"high"|"medium"|"low"|"info", "category": "security"|"bug"|"performance"|"style"|"maintainability", "line_hint": "<=15 words locating the issue (function name / approximate line)", "issue": "<=40 words, concrete", "suggestion": "<=40 words, actionable fix"}],
 "overall_assessment": "<=90 words: code quality, main risks, what to fix first",
 "risk_level": "high"|"medium"|"low"}
Rules: 0-12 findings; report ONLY issues actually present in the snippet — never pad. Zero findings is a valid answer for clean code (keep overall_assessment). Order findings most-severe-first. Output the JSON object only.`;

export async function generateCodeReview(
  input: CodeReviewInput,
  deadline: number,
): Promise<CodeReviewResult> {
  const zai = await zaiHost.create();
  const user = `Language: ${input.language}\nFocus: ${input.focus}\n\nCODE:\n${input.code}`;

  const validated = await askJson(
    zai,
    CODE_SYSTEM,
    user,
    (c): Validated<{ findings: CodeReviewFinding[]; overall: string; risk: CodeReviewResult["risk_level"] }> => {
      const o = c as { findings?: unknown; overall_assessment?: unknown; risk_level?: unknown };
      const overall = str(o.overall_assessment, 1200);
      if (!overall) return { error: "missing_overall" };
      if (!Array.isArray(o.findings)) return { error: "missing_findings" };
      const findings: CodeReviewFinding[] = [];
      for (const f of o.findings.slice(0, 12)) {
        const ff = f as Record<string, unknown>;
        const severity = str(ff.severity, 20);
        const category = str(ff.category, 20);
        const issue = str(ff.issue, 500);
        if (!SEVERITIES.has(severity) || !CATEGORIES.has(category) || !issue) continue;
        findings.push({
          severity: severity as CodeReviewFinding["severity"],
          category: category as CodeReviewFinding["category"],
          line_hint: str(ff.line_hint, 160) || "unspecified",
          issue,
          suggestion: str(ff.suggestion, 500) || "n/a",
        });
      }
      const risk = str(o.risk_level, 10);
      const riskSafe: CodeReviewResult["risk_level"] =
        risk === "high" || risk === "medium" || risk === "low" ? risk : "medium";
      return { findings, overall, risk: riskSafe };
    },
    deadline,
  );

  return {
    ok: true,
    language: input.language,
    focus: input.focus,
    findings: validated.findings,
    overall_assessment: validated.overall,
    risk_level: validated.risk,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI static review of the submitted snippet only (no execution, no dependency analysis, no full-repo context). Findings are prioritized hypotheses to verify — not a security audit.",
    catalog_url: X402_CATALOG_URL,
  };
}

/* ================================================ 8. sentiment-scan ($0.02) */

export interface SentimentScanInput {
  topic: string;
  recencyDays: number; // 0 | 7 | 30
  maxSources: number; // 4..8
}

export interface SentimentDriver {
  driver: string;
  stance: "positive" | "negative" | "neutral" | "mixed";
  source_url: string;
  source_title: string;
}

export interface SentimentScanResult {
  ok: true;
  topic: string;
  sentiment: "positive" | "negative" | "neutral" | "mixed";
  sentiment_score: number; // -1 .. 1, engine-computed
  stance_breakdown: { positive: number; negative: number; neutral: number; mixed: number };
  narrative: string;
  drivers: SentimentDriver[];
  sources: Array<{ url: string; title: string; date: string | null; retrieved_at: string }>;
  caveats: string;
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

const STANCES = new Set(["positive", "negative", "neutral", "mixed"]);
const SENTIMENT_SYSTEM = `You are a media-sentiment analyst for AI agents. You receive numbered web sources (title, url, date, content_type, text) about one topic. Produce ONLY a JSON object with this exact shape:
{"source_stances": [{"source_index": <0-based index>, "stance": "positive"|"negative"|"neutral"|"mixed", "reason": "<=20 words"}],
 "overall": {"sentiment": "positive"|"negative"|"neutral"|"mixed", "narrative": "<=110 words: what is driving the sentiment, with specifics"},
 "drivers": [{"driver": "<=15 words, one concrete sentiment driver", "stance": "positive"|"negative"|"neutral"|"mixed", "source_index": <index>}],
 "caveats": "<=40 words: coverage gaps, source bias, staleness"}
Rules: classify EVERY numbered source. Base stances on what the source text actually says — never guess. Drivers must cite real source content. If sources conflict, overall sentiment is "mixed". Output the JSON object only.`;

export async function generateSentimentScan(
  input: SentimentScanInput,
  deadline: number,
): Promise<SentimentScanResult> {
  const zai = await zaiHost.create();
  const searchResults = await runWebSearches(
    { topic: input.topic, focus: "news reactions sentiment", recencyDays: input.recencyDays },
    zai,
    deadline,
  );
  const terms = relevanceTerms(input.topic);
  const selected = selectSources(searchResults, input.maxSources, terms);
  if (selected.length < 3) throw new BriefEngineError("insufficient_sources", "fewer than 3 selectable sources");

  /* Read the top 4 in full; the rest contribute snippet-basis (honestly labeled). */
  const readBatch = selected.slice(0, 4);
  const snippetBatch = selected.slice(4);
  const read = await readPages(readBatch, deadline);
  const snippetSources: FactSource[] = snippetBatch.map((it) => ({
    url: it.url,
    title: str(it.name, 200),
    date: it.date && it.date !== "N/A" ? it.date : null,
    retrieved_at: new Date().toISOString(),
    text: `Search-result snippet: ${str(it.name, 200)}. ${str(it.snippet, 1200)}`.slice(0, 1500),
    content_type: "snippet" as const,
  }));
  const sources: FactSource[] = [...read, ...snippetSources];
  if (sources.length < 3) throw new BriefEngineError("insufficient_sources", "too few usable sources after reads");

  const user = `Topic: ${input.topic}\n\nSOURCES:\n${sources
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text.slice(0, 3500)}`,
    )
    .join("\n\n---\n\n")}`;

  const validated = await askJson(
    zai,
    SENTIMENT_SYSTEM,
    user,
    (c): Validated<{
      stances: Array<{ idx: number; stance: SentimentDriver["stance"] }>;
      overall: { sentiment: SentimentScanResult["sentiment"]; narrative: string };
      drivers: Array<{ driver: string; stance: SentimentDriver["stance"]; idx: number }>;
      caveats: string;
    }> => {
      const o = c as {
        source_stances?: unknown;
        overall?: { sentiment?: unknown; narrative?: unknown };
        drivers?: unknown;
        caveats?: unknown;
      };
      if (!Array.isArray(o.source_stances) || o.source_stances.length < 3) return { error: "missing_stances" };
      const stances: Array<{ idx: number; stance: SentimentDriver["stance"] }> = [];
      for (const s of o.source_stances) {
        const ss = s as { source_index?: unknown; stance?: unknown };
        const idx = typeof ss.source_index === "number" ? Math.floor(ss.source_index) : -1;
        const stance = str(ss.stance, 12);
        if (idx < 0 || idx >= sources.length || !STANCES.has(stance)) continue;
        stances.push({ idx, stance: stance as SentimentDriver["stance"] });
      }
      if (stances.length < 3) return { error: "stances_failed_validation" };
      const sent = str(o.overall?.sentiment, 12);
      if (!STANCES.has(sent)) return { error: "missing_overall" };
      const narrative = str(o.overall?.narrative, 1400);
      if (!narrative) return { error: "missing_narrative" };
      const drivers: Array<{ driver: string; stance: SentimentDriver["stance"]; idx: number }> = [];
      if (Array.isArray(o.drivers)) {
        for (const d of o.drivers.slice(0, 6)) {
          const dd = d as { driver?: unknown; stance?: unknown; source_index?: unknown };
          const driver = str(dd.driver, 160);
          const stance = str(dd.stance, 12);
          const idx = typeof dd.source_index === "number" ? Math.floor(dd.source_index) : -1;
          if (driver && STANCES.has(stance) && idx >= 0 && idx < sources.length) {
            drivers.push({ driver, stance: stance as SentimentDriver["stance"], idx });
          }
        }
      }
      return {
        stances,
        overall: { sentiment: sent as SentimentScanResult["sentiment"], narrative },
        drivers,
        caveats: str(o.caveats, 400),
      };
    },
    deadline,
  );

  /* Engine-computed breakdown + score (never LLM-asserted). */
  const breakdown = { positive: 0, negative: 0, neutral: 0, mixed: 0 };
  for (const s of validated.stances) breakdown[s.stance] += 1;
  const total = validated.stances.length || 1;
  const score = Number(((breakdown.positive - breakdown.negative) / total).toFixed(2));

  return {
    ok: true,
    topic: input.topic,
    sentiment: validated.overall.sentiment,
    sentiment_score: Math.max(-1, Math.min(1, score)),
    stance_breakdown: breakdown,
    narrative: validated.overall.narrative,
    drivers: validated.drivers.map((d) => ({
      driver: d.driver,
      stance: d.stance,
      source_url: sources[d.idx].url,
      source_title: sources[d.idx].title,
    })),
    sources: sources.map(({ text: _t, content_type: _c, ...meta }) => meta),
    caveats: validated.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI sentiment classification of live web sources retrieved at generation time; stance counts and the -1..1 score are computed from per-source classifications. Media sentiment is not market prediction. Sources labeled content_type=snippet are search-result extracts.",
    catalog_url: X402_CATALOG_URL,
  };
}

/* =================================================== 9. data-extract ($0.03) */

export interface ExtractFieldInput {
  name: string;
  description: string;
}

export interface DataExtractInput {
  url: string;
  fields: ExtractFieldInput[];
}

export interface ExtractedField {
  name: string;
  description: string;
  found: boolean;
  value: string;
  evidence_excerpt: string;
  evidence_verified: boolean;
  confidence: "high" | "medium" | "low" | "none";
}

export interface DataExtractResult {
  ok: true;
  url: string;
  title: string;
  fields: ExtractedField[];
  found_count: number;
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

const EXTRACT_SYSTEM = `You are a data-extraction engine for AI agents. You receive ONE web page (title, url, text) and a list of named fields to extract. Produce ONLY a JSON object with this exact shape:
{"fields": [{"name": "<exactly the requested field name>", "found": true|false, "value": "<the extracted value, <=100 words, plain text>", "evidence_excerpt": "<=200 chars copied VERBATIM from the page text supporting the value>", "confidence": "high"|"medium"|"low"}]}
Rules: extract ONLY values actually present in the page text. If a field is not on the page, found=false, value="", evidence_excerpt="". The evidence_excerpt MUST be a verbatim substring of the page text (copy it exactly). Never infer, compute, or guess values. Output the JSON object only.`;

export async function generateDataExtract(
  input: DataExtractInput,
  deadline: number,
): Promise<DataExtractResult> {
  const zai = await zaiHost.create();
  const page = await readOnePage(zai, input.url, 20_000, deadline);

  const user = `PAGE URL: ${page.url}\nPAGE TITLE: ${page.title}\n\nPAGE TEXT:\n${page.text}\n\nFIELDS TO EXTRACT:\n${input.fields
    .map((f) => `- ${f.name}: ${f.description}`)
    .join("\n")}`;

  const validated = await askJson(
    zai,
    EXTRACT_SYSTEM,
    user,
    (c): Validated<Array<{ name: string; found: boolean; value: string; excerpt: string; confidence: ExtractedField["confidence"] }>> => {
      const o = c as { fields?: unknown };
      if (!Array.isArray(o.fields) || o.fields.length === 0) return { error: "missing_fields" };
      const out: Array<{ name: string; found: boolean; value: string; excerpt: string; confidence: ExtractedField["confidence"] }> = [];
      const wanted = new Map(input.fields.map((f) => [f.name.toLowerCase(), f.name]));
      for (const f of o.fields) {
        const ff = f as Record<string, unknown>;
        const rawName = str(ff.name, 120);
        const name = wanted.get(rawName.toLowerCase());
        if (!name) continue; // drop hallucinated field names
        const found = ff.found === true;
        const value = str(ff.value, 700);
        const excerpt = str(ff.evidence_excerpt, 300);
        const conf = str(ff.confidence, 10);
        const confidence: ExtractedField["confidence"] =
          conf === "high" || conf === "medium" || conf === "low" ? conf : "low";
        if (found && (!value || excerpt.length < 10)) continue;
        out.push({ name, found, value: found ? value : "", excerpt: found ? excerpt : "", confidence: found ? confidence : "none" });
      }
      if (out.length < Math.min(1, input.fields.length)) return { error: "fields_failed_validation" };
      // every requested field must appear exactly once
      const names = new Set(out.map((f) => f.name));
      for (const f of input.fields) {
        if (!names.has(f.name)) {
          out.push({ name: f.name, found: false, value: "", excerpt: "", confidence: "none" });
        }
      }
      return out;
    },
    deadline,
  );

  /* Honesty check: verify verbatim evidence against the page text; downgrade
     non-verbatim excerpts instead of trusting them. */
  const norm = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
  const pageNorm = norm(page.text);
  const fields: ExtractedField[] = validated.map((f) => {
    const verified = f.found && f.excerpt.length >= 10 && pageNorm.includes(norm(f.excerpt));
    return {
      name: f.name,
      description: input.fields.find((x) => x.name === f.name)?.description ?? "",
      found: f.found,
      value: f.value,
      evidence_excerpt: f.excerpt,
      evidence_verified: verified,
      confidence: verified ? f.confidence : f.found ? "low" : ("none" as ExtractedField["confidence"]),
    };
  });

  return {
    ok: true,
    url: input.url,
    title: page.title,
    fields,
    found_count: fields.filter((f) => f.found).length,
    generated_at: new Date().toISOString(),
    disclosure: `Structured extraction from the single page at ${input.url}, read live at generation time. evidence_excerpt is the verbatim page text backing each value; evidence_verified=true means the engine confirmed the excerpt appears in the page (unverified excerpts are confidence-downgraded to low). Values not present on the page are returned found=false, never guessed.`,
    catalog_url: X402_CATALOG_URL,
  };
}

/* ======================================================= 10. compare ($0.04) */

export interface CompareInput {
  options: string[]; // 2..4
  criteria: string[]; // 1..5 (buyer-provided or engine defaults)
  maxSourcesPerOption: number; // 2..3
}

export interface CompareCell {
  criterion: string;
  findings: Record<string, string>; // option -> finding
}

export interface CompareResult {
  ok: true;
  options: string[];
  criteria: string[];
  comparison: CompareCell[];
  summary: string;
  recommendation: {
    best_overall: string;
    rationale: string;
    best_per_use_case: Array<{ use_case: string; pick: string }>;
  };
  sources: Array<{ option: string; url: string; title: string; date: string | null; retrieved_at: string }>;
  confidence: "high" | "medium" | "low";
  caveats: string;
  generated_at: string;
  disclosure: string;
  catalog_url: string;
}

const COMPARE_SYSTEM = `You are a comparison analyst for AI agents. You receive web sources grouped under 2-4 named options, plus comparison criteria. Produce ONLY a JSON object with this exact shape:
{"comparison": [{"criterion": "<exactly one of the given criteria>", "findings": {"<option name>": "<=35 words: how this option performs on this criterion, grounded in that option's sources"} for each option}],
 "summary": "<=110 words: the overall landscape and the decisive differences",
 "recommendation": {"best_overall": "<one option name, or 'no_clear_winner'>", "rationale": "<=60 words grounded in the findings", "best_per_use_case": [{"use_case": "<=12 words", "pick": "<one option name>"}]},
 "confidence": "high"|"medium"|"low",
 "caveats": "<=50 words: coverage gaps, bias, staleness"}
Rules: every finding MUST be supported by that option's source texts — never invent facts. Use the option names and criterion strings EXACTLY as given. If evidence is thin for an option, say so in the finding and lower confidence. 0-3 best_per_use_case entries. Output the JSON object only.`;

export async function generateCompare(
  input: CompareInput,
  deadline: number,
): Promise<CompareResult> {
  const zai = await zaiHost.create();

  /* Per-option research: search -> select -> read, all options in parallel
     (each option's reads run at concurrency 2 inside readPages; the route's
     global slot guard caps concurrent compare generations at 2). */
  const perOption = await Promise.all(
    input.options.map(async (option) => {
      const results = await runWebSearches(
        { topic: option, focus: "review comparison specs", recencyDays: 0 },
        zai,
        deadline,
      );
      const selected = selectSources(results, input.maxSourcesPerOption, relevanceTerms(option));
      if (selected.length === 0) throw new BriefEngineError("insufficient_sources", `no sources for option: ${option}`);
      const read = await readPages(selected, deadline);
      if (read.length === 0) throw new BriefEngineError("insufficient_sources", `no readable sources for option: ${option}`);
      return { option, sources: read };
    }),
  );

  const flat: Array<{ option: string; source: FactSource }> = perOption.flatMap((p) =>
    p.sources.map((source) => ({ option: p.option, source })),
  );

  const user = `OPTIONS: ${input.options.join(" | ")}\nCRITERIA: ${input.criteria.join(" | ")}\n\nSOURCES BY OPTION:\n${perOption
    .map(
      (p) =>
        `### OPTION: ${p.option}\n${p.sources
          .map((s, i) => `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text.slice(0, 3000)}`)
          .join("\n\n")}`,
    )
    .join("\n\n======\n\n")}`;

  const validated = await askJson(
    zai,
    COMPARE_SYSTEM,
    user,
    (c): Validated<{
      comparison: CompareCell[];
      summary: string;
      recommendation: CompareResult["recommendation"];
      confidence: CompareResult["confidence"];
      caveats: string;
    }> => {
      const o = c as {
        comparison?: unknown;
        summary?: unknown;
        recommendation?: Record<string, unknown>;
        confidence?: unknown;
        caveats?: unknown;
      };
      const summary = str(o.summary, 1400);
      if (!summary) return { error: "missing_summary" };
      if (!Array.isArray(o.comparison) || o.comparison.length < 1) return { error: "missing_comparison" };
      const optionSet = new Set(input.options);
      const cells: CompareCell[] = [];
      for (const cell of o.comparison.slice(0, input.criteria.length)) {
        const cc = cell as { criterion?: unknown; findings?: unknown };
        const criterion = str(cc.criterion, 120);
        if (!criterion) continue;
        const findings: Record<string, string> = {};
        if (cc.findings && typeof cc.findings === "object") {
          for (const [opt, finding] of Object.entries(cc.findings as Record<string, unknown>)) {
            if (optionSet.has(opt) && typeof finding === "string" && finding.trim()) {
              findings[opt] = finding.trim().slice(0, 400);
            }
          }
        }
        if (Object.keys(findings).length >= 2) cells.push({ criterion, findings });
      }
      if (cells.length < 1) return { error: "comparison_failed_validation" };
      const rec = o.recommendation ?? {};
      const bestOverall = str(rec.best_overall, 120);
      const rationale = str(rec.rationale, 700);
      if (!bestOverall || !rationale) return { error: "missing_recommendation" };
      const useCases: Array<{ use_case: string; pick: string }> = [];
      if (Array.isArray(rec.best_per_use_case)) {
        for (const u of rec.best_per_use_case.slice(0, 3)) {
          const uu = u as { use_case?: unknown; pick?: unknown };
          const useCase = str(uu.use_case, 140);
          const pick = str(uu.pick, 120);
          if (useCase && pick && (optionSet.has(pick) || pick === "no_clear_winner")) {
            useCases.push({ use_case: useCase, pick });
          }
        }
      }
      const conf = str(o.confidence, 10);
      const confidence: CompareResult["confidence"] =
        conf === "high" || conf === "medium" || conf === "low" ? conf : "low";
      return {
        comparison: cells,
        summary,
        recommendation: { best_overall: bestOverall, rationale, best_per_use_case: useCases },
        confidence,
        caveats: str(o.caveats, 500),
      };
    },
    deadline,
    60_000,
  );

  return {
    ok: true,
    options: input.options,
    criteria: input.criteria,
    comparison: validated.comparison,
    summary: validated.summary,
    recommendation: validated.recommendation,
    sources: flat.map(({ option, source }) => ({
      option,
      url: source.url,
      title: source.title,
      date: source.date,
      retrieved_at: source.retrieved_at,
    })),
    confidence: validated.confidence,
    caveats: validated.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI comparison synthesized from per-option live web sources (each option researched independently; source list tags which option each source supported). Findings are grounded in the cited sources; thin evidence for an option is disclosed rather than guessed. Recommendation is decision support, not advice.",
    catalog_url: X402_CATALOG_URL,
  };
}
