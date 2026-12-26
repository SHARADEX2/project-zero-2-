/**
 * Quick Brief engine (OPP-014 second SKU, session 18).
 *
 * The flagship Research Brief ($0.05) reads full pages — slow (~30s) and priced for
 * deep work. The live PayAI catalog band is $0.002–$0.50 with 39/100 research-class
 * listings; a FAST, CHEAP tier captures buyers who need a cited answer in seconds
 * and won't pay flagship price. Each settled resource is indexed separately by the
 * facilitator's discovery catalog, so a second SKU also widens the Bazaar surface.
 *
 * Product shape: 1 live web search → relevance-ranked top sources → snippet-level
 * synthesis → cited key points. NO page reads (that is the speed/cost trade).
 *
 * Honesty rules baked in:
 *  - Every key point carries the source URL it came from (validated against the
 *    real search-result list — no invented citations).
 *  - confidence is NEVER "high": the basis is search-result snippets, not full
 *    page text. Engine-computed (distinct-host count + citation density), not
 *    LLM-claimed.
 *  - disclosure states the snippet-only basis explicitly.
 *  - On any upstream failure the engine throws — the route returns >=400 and the
 *    x402 middleware never settles (buyer never charged for a failed answer).
 */
import zaiHost from "@/lib/zai";
import {
  BriefEngineError,
  relevanceTerms,
  selectSources,
  withTimeout,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";

// The route (and callers) import the error class from THIS module — re-export it.
export { BriefEngineError };

export interface QuickBriefInput {
  topic: string;
  recencyDays: number; // 0 | 7 | 30 | 90 | 365
  maxFindings: number; // 3..6
}

export interface QuickPoint {
  point: string;
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface QuickBriefResult {
  ok: true;
  topic: string;
  answer: string;
  key_points: QuickPoint[];
  sources: Array<{
    url: string;
    title: string;
    date: string | null;
    retrieved_at: string;
    basis: "snippet";
  }>;
  confidence: "medium" | "low";
  caveats: string;
  generated_at: string;
  disclosure: string;
}

/* ------------------------------------------------------------------ config */

const SEARCH_NUM = 10;
const SEARCH_TIMEOUT_MS = 12_000;
const LLM_TIMEOUT_MS = 20_000;
const SNIPPET_CHARS = 320;
const MIN_SOURCES = 3;
const MAX_SOURCES = 6;

const QUICK_SYSTEM_PROMPT = `You are a fast research assistant for AI agents. You receive numbered search results (title, url, date, snippet). Produce ONLY a JSON object with this exact shape:
{"answer": "<=80 words, plain text, directly answering the request",
 "key_points": [{"point": "<=30 words, one concrete fact/claim visible IN THE SNIPPETS", "source_index": <0-based index into the numbered results>}],
 "caveats": "<=40 words: gaps, contradictions, staleness"}
Rules: 3-6 key_points. Every point MUST be supported by the cited snippet text — never invent facts or numbers. If results are thin, off-topic, or contradictory, say so in caveats. Output the JSON object only — no markdown fences, no commentary.`;

interface SynthesisShape {
  answer?: unknown;
  key_points?: unknown;
  caveats?: unknown;
}

function validateSynthesis(
  raw: string,
  sources: SearchItem[],
): { answer: string; points: Array<{ point: string; idx: number }>; caveats: string } | { error: string } {
  let parsed: SynthesisShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as SynthesisShape;
  } catch {
    return { error: "not_json" };
  }
  const answer = typeof parsed.answer === "string" ? parsed.answer.trim().slice(0, 900) : "";
  if (!answer) return { error: "missing_answer" };

  if (!Array.isArray(parsed.key_points) || parsed.key_points.length < 3) {
    return { error: "missing_points" };
  }
  const points: Array<{ point: string; idx: number }> = [];
  for (const kp of parsed.key_points.slice(0, 8)) {
    const p = kp as { point?: unknown; source_index?: unknown };
    const point = typeof p?.point === "string" ? p.point.trim().slice(0, 400) : "";
    const idx = typeof p?.source_index === "number" ? Math.floor(p.source_index) : -1;
    if (!point || idx < 0 || idx >= sources.length) continue;
    points.push({ point, idx });
  }
  if (points.length < 3) return { error: "points_failed_validation" };

  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 400) : "";
  return { answer, points, caveats };
}

/* ----------------------------------------------------------------- engine */

async function searchOnce(
  topic: string,
  recencyDays: number,
  zai: ZaiClient,
  deadline: number,
): Promise<SearchItem[]> {
  if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before search");
  const args =
    recencyDays > 0
      ? { query: topic, num: SEARCH_NUM, recency_days: recencyDays }
      : { query: topic, num: SEARCH_NUM };
  try {
    const res = (await withTimeout(
      zai.functions.invoke("web_search" as never, args as never) as never,
      SEARCH_TIMEOUT_MS,
      "search",
    )) as unknown as SearchItem[];
    const items = Array.isArray(res)
      ? res.filter((r) => r && typeof r.url === "string" && /^https?:\/\//i.test(r.url))
      : [];
    if (items.length === 0) throw new BriefEngineError("search", "no search results");
    return items;
  } catch (e) {
    if (e instanceof BriefEngineError) throw e;
    throw new BriefEngineError("search", "search upstream failed");
  }
}

async function synthesizeQuick(
  topic: string,
  sources: SearchItem[],
  zai: ZaiClient,
  deadline: number,
): Promise<{ answer: string; points: Array<{ point: string; idx: number }>; caveats: string }> {
  const sourcesBlock = sources
    .map((s, i) => {
      const snippet = (s.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS);
      return `[${i}] ${s.name}\nURL: ${s.url}\nDATE: ${s.date && s.date !== "N/A" ? s.date : "unknown"}\nSNIPPET: ${snippet}`;
    })
    .join("\n\n");

  const userPrompt = `Request: ${topic}\n\nSEARCH RESULTS:\n${sourcesBlock}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: QUICK_SYSTEM_PROMPT },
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

/**
 * Generate a quick brief. `deadline` is an epoch-ms timestamp respected between
 * phases (the route computes it from its total budget).
 */
export async function generateQuickBrief(
  input: QuickBriefInput,
  deadline: number,
): Promise<QuickBriefResult> {
  const zai = await zaiHost.create();

  const items = await searchOnce(input.topic, input.recencyDays, zai, deadline);
  const terms = relevanceTerms(input.topic);
  const selected = selectSources(items, MAX_SOURCES, terms);
  if (selected.length < MIN_SOURCES) {
    throw new BriefEngineError("insufficient_sources", `only ${selected.length} selectable source(s)`);
  }

  const synth = await synthesizeQuick(input.topic, selected, zai, deadline);

  // Engine-computed confidence — snippet basis can never be "high".
  const hosts = new Set(selected.map((s) => new URL(s.url).host.toLowerCase()));
  const confidence: "medium" | "low" =
    synth.points.length >= 3 && hosts.size >= 3 && selected.length >= 4 ? "medium" : "low";

  const retrieved_at = new Date().toISOString();
  return {
    ok: true,
    topic: input.topic,
    answer: synth.answer,
    key_points: synth.points.map((p) => ({
      point: p.point,
      source_url: selected[p.idx].url,
      source_title: (selected[p.idx].name || "").slice(0, 200),
      source_date: selected[p.idx].date && selected[p.idx].date !== "N/A" ? selected[p.idx].date! : null,
    })),
    sources: selected.map((s) => ({
      url: s.url,
      title: (s.name || "").slice(0, 200),
      date: s.date && s.date !== "N/A" ? s.date : null,
      retrieved_at,
      basis: "snippet" as const,
    })),
    confidence,
    caveats:
      synth.caveats ||
      "Snippet-level synthesis: claims rest on search-result extracts, not full page reads.",
    generated_at: retrieved_at,
    disclosure:
      "AI-synthesized from live web-search snippets retrieved at generation time; every key point cites its source URL. Full source pages were NOT read at this price tier — verify critical facts independently, or use the $0.05 Research Brief for full-page depth.",
  };
}
