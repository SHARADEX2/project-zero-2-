/**
 * market-pulse engine (8th SKU, s352-user-session — owner directive "increase to
 * 10 from 4"). POST /api/x402/market-pulse
 *   Body: { "asset": string 3..80 chars (required, e.g. "Base network" or "SOL"),
 *           "recency_days"?: 1|7|30 (default 7),
 *           "max_sources"?: 3..6 (default 4) }
 *
 * Live snapshot of a crypto asset/sector: dual web search → 3-6 full pages →
 * price context, momentum read with evidence, news drivers, risks — every claim
 * cited. HONESTY CONTRACT: momentum follows only from retrieved sources
 * ("unclear" is a first-class outcome); informational only, NOT financial
 * advice. Priced $0.03.
 */
import zaiHost from "@/lib/zai";
import {
  BriefEngineError,
  readPages,
  relevanceTerms,
  runWebSearches,
  selectSources,
  withTimeout,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";

export interface MarketPulseInput {
  asset: string;
  recencyDays: number;
  maxSources: number;
}

export interface PulseEvidence {
  point: string;
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface MarketPulseResult {
  ok: true;
  asset: string;
  price_context: string;
  momentum: "bullish" | "bearish" | "mixed" | "unclear";
  momentum_confidence: "high" | "medium" | "low";
  momentum_evidence: PulseEvidence[];
  news_drivers: PulseEvidence[];
  risks: PulseEvidence[];
  sources: Array<{ url: string; title: string; date: string | null; retrieved_at: string }>;
  generated_at: string;
  disclosure: string;
}

const LLM_TIMEOUT_MS = 60_000;
const MIN_SOURCES = 2;

export class PulseEngineError extends BriefEngineError {}

const MOMENTUMS = new Set(["bullish", "bearish", "mixed", "unclear"]);

const SYSTEM_PROMPT = `You are a market-pulse engine for AI agents. You receive an asset/sector name and numbered web sources (title, url, date, content_type, extracted text). Produce a live snapshot. Output ONLY a JSON object with this exact shape:
{"price_context": "<=50 words: current price level/range or TVL/metric context as stated by sources, with approximate figure and as-of date",
 "momentum": "bullish" | "bearish" | "mixed" | "unclear",
 "momentum_evidence": [{"point": "<=30 words: one concrete signal FROM A SOURCE", "source_index": <0-based index>}],
 "news_drivers": [{"point": "<=30 words: one concrete event/announcement FROM A SOURCE", "source_index": <0-based index>}],
 "risks": [{"point": "<=30 words: one concrete risk/counter-signal FROM A SOURCE", "source_index": <0-based index>}],
 "momentum_confidence": "high" | "medium" | "low"}
Rules: every point MUST come from the cited source text — never your own knowledge or price memory. Use "unclear" when sources conflict or are too thin — do NOT guess. 2-4 momentum_evidence for a non-unclear read; 1-4 news_drivers; 1-3 risks (may be empty only if no source mentions any risk — then add {"point": "no risks surfaced in retrieved sources", "source_index": 0}). Output the JSON object only — no markdown fences, no commentary.`;

interface PulseShape {
  price_context?: unknown;
  momentum?: unknown;
  momentum_evidence?: unknown;
  news_drivers?: unknown;
  risks?: unknown;
  momentum_confidence?: unknown;
}

interface RawPoint {
  point?: unknown;
  source_index?: unknown;
}

function toEvidence(
  arr: unknown,
  sources: Array<{ url: string; title: string; date: string | null }>,
  cap: number,
  min: number,
): PulseEvidence[] | null {
  if (!Array.isArray(arr) || arr.length < min) return null;
  const out: PulseEvidence[] = [];
  for (const p of arr.slice(0, cap)) {
    const obj = p as RawPoint;
    const point = typeof obj?.point === "string" ? obj.point.trim().slice(0, 400) : "";
    const idx = typeof obj?.source_index === "number" ? Math.floor(obj.source_index) : -1;
    if (!point || idx < 0 || idx >= sources.length) continue;
    out.push({
      point,
      source_url: sources[idx].url,
      source_title: sources[idx].title,
      source_date: sources[idx].date,
    });
  }
  return out.length >= min ? out : null;
}

async function synthesize(
  input: MarketPulseInput,
  sources: Array<{ text: string; url: string; title: string; date: string | null; content_type: "page" | "snippet" }>,
  deadline: number,
): Promise<Omit<MarketPulseResult, "ok" | "asset" | "sources" | "generated_at" | "disclosure">> {
  const zai = await zaiHost.create();
  const sourcesBlock = sources
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");
  const userPrompt = `ASSET/SECTOR: ${input.asset}\n\nSOURCES:\n${sourcesBlock}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new PulseEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded points). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;

    const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    let parsed: PulseShape;
    try {
      parsed = JSON.parse(trimmed) as PulseShape;
    } catch {
      continue;
    }

    const momentum = typeof parsed.momentum === "string" ? parsed.momentum : "";
    if (!MOMENTUMS.has(momentum)) continue;
    const priceContext =
      typeof parsed.price_context === "string" ? parsed.price_context.trim().slice(0, 700) : "";
    if (!priceContext) continue;
    const confidence =
      parsed.momentum_confidence === "high" || parsed.momentum_confidence === "medium"
        ? parsed.momentum_confidence
        : "low";

    const meta = sources.map(({ url, title, date }) => ({ url, title, date }));
    const mEvid = toEvidence(parsed.momentum_evidence, meta, 4, momentum === "unclear" ? 1 : 2);
    const drivers = toEvidence(parsed.news_drivers, meta, 4, 1);
    const risks = toEvidence(parsed.risks, meta, 3, 1);
    if (!mEvid || !drivers || !risks) continue;

    return {
      price_context: priceContext,
      momentum: momentum as MarketPulseResult["momentum"],
      momentum_confidence: confidence,
      momentum_evidence: mEvid,
      news_drivers: drivers,
      risks,
    };
  }
  throw new PulseEngineError("synthesize", "could not produce valid pulse JSON after 2 attempts");
}

export async function generateMarketPulse(
  input: MarketPulseInput,
  deadline: number,
): Promise<MarketPulseResult> {
  const zai: ZaiClient = await zaiHost.create();

  const searchResults: SearchItem[] = await runWebSearches(
    {
      topic: input.asset,
      focus: "price news market analysis",
      recencyDays: input.recencyDays,
    },
    zai,
    deadline,
  );

  const terms = relevanceTerms(input.asset, "price news market");
  const selected = selectSources(searchResults, input.maxSources, terms);
  // Recency-admissibility guard: search backends do not hard-enforce the recency
  // window and may return stale dated results. A dated source older than the
  // requested window (+2d slop) must NOT feed a "live" pulse — drop it here and
  // fail closed if too few remain. Undated sources are kept (ranked by the
  // backend's freshness ordering; citation URLs remain verifiable downstream).
  {
    const slopMs = (Math.max(input.recencyDays, 1) + 2) * 86_400_000;
    const cutoff = Date.now() - slopMs;
    const fresh = selected.filter((s) => {
      if (!s.date) return true;
      const t = Date.parse(s.date);
      return !Number.isFinite(t) || t >= cutoff;
    });
    if (fresh.length < selected.length) {
      console.error(
        `[market-pulse] recency guard: dropped ${selected.length - fresh.length} stale dated source(s) (window ${input.recencyDays}d)`,
      );
    }
    selected.length = 0;
    selected.push(...fresh);
  }
  if (selected.length < MIN_SOURCES) {
    throw new PulseEngineError(
      "insufficient_sources",
      `fewer than 2 in-window sources (search leaked stale results for a ${input.recencyDays}d pulse)`,
    );
  }

  const read = await readPages(selected, deadline);
  const pulse = await synthesize(input, read, deadline);

  return {
    ok: true,
    asset: input.asset,
    ...pulse,
    sources: read.map(({ text: _text, ...meta }) => meta),
    generated_at: new Date().toISOString(),
    disclosure:
      "AI market snapshot synthesized ONLY from live web sources retrieved at generation time; every evidence point cites its source URL. 'unclear' momentum means sources conflicted or were thin — the engine does not guess. INFORMATIONAL ONLY — this is not financial advice, not a recommendation, and prices may be stale by the time you read this; verify before acting.",
  };
}
