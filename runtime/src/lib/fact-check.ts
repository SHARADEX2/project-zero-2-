/**
 * fact-check engine (x402-growth s348, owner directive "improve and focus more
 * on x402") — 4th SKU of the flagship family.
 *
 *   POST /api/x402/fact-check
 *   Body: { "claim": string 10..300 chars (required),
 *           "context"?: string <=200 chars (scope/angle for the searches),
 *           "recency_days"?: 0|7|30|90|365 (default 0),
 *           "max_sources"?: 3..6 (default 4) }
 *
 * Verifies a factual claim against LIVE web evidence: dual web search →
 * relevance-ranked source selection → reads 3-6 full pages (snippet fallback,
 * honestly labeled) → LLM verdict synthesis with per-evidence stance.
 *
 * HONESTY CONTRACT (the whole product is the honesty):
 *   - verdict is grounded ONLY in retrieved source text; never invented.
 *   - "unverifiable" is a first-class outcome: if sources do not address the
 *     claim, the engine returns unverifiable with confidence "low" — it must
 *     not guess. A verdict of supported/refuted/partially_supported always
 *     carries ≥2 evidence items, each citing its source URL.
 *   - settlement happens ONLY after the handler returns success; invalid
 *     input, rate limits, upstream failures and timeouts are never charged.
 *
 * Priced $0.02 (env X402_FACT_PRICE): reads 3-6 full pages like the $0.05
 * Research Brief but produces a narrow verdict output — inside the live PayAI
 * band ($0.002–$0.50), positioned between quick-brief ($0.01) and research-brief
 * ($0.05). Reuses the flagship's search/select/read phases via exported helpers.
 */
import zaiHost from "@/lib/zai";
import {
  BriefEngineError,
  relevanceTerms,
  selectSources,
  withTimeout,
  runWebSearches,
  readPages,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";

export interface FactCheckInput {
  claim: string;
  context?: string;
  recencyDays: number;
  maxSources: number;
}

export type FactVerdict = "supported" | "refuted" | "partially_supported" | "unverifiable";

export interface FactEvidence {
  point: string;
  stance: "supports" | "refutes" | "mixed" | "context";
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface FactCheckResult {
  ok: true;
  claim: string;
  verdict: FactVerdict;
  verdict_confidence: "high" | "medium" | "low";
  evidence: FactEvidence[];
  sources: Array<{ url: string; title: string; date: string | null; retrieved_at: string }>;
  reasoning: string;
  caveats: string;
  generated_at: string;
  disclosure: string;
}

const SEARCH_NUM = 10;
const SEARCH_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 60_000;
const MIN_SOURCES = 2;

export class FactEngineError extends BriefEngineError {}

const VERDICTS: ReadonlySet<string> = new Set([
  "supported",
  "refuted",
  "partially_supported",
  "unverifiable",
]);

const STANCES: ReadonlySet<string> = new Set(["supports", "refutes", "mixed", "context"]);

const SYSTEM_PROMPT = `You are a fact-checking engine for AI agents. You receive a factual claim and numbered web sources (title, url, date, content_type, extracted text). Decide whether the sources support the claim. Produce ONLY a JSON object with this exact shape:
{"verdict": "supported" | "refuted" | "partially_supported" | "unverifiable",
 "verdict_confidence": "high" | "medium" | "low",
 "evidence": [{"point": "<=40 words, one concrete fact FROM THE SOURCES relevant to the claim", "stance": "supports" | "refutes" | "mixed" | "context", "source_index": <0-based index into the numbered sources>}],
 "reasoning": "<=100 words: how the evidence leads to the verdict",
 "caveats": "<=50 words: gaps, contradictions, staleness"}
Rules: verdict MUST follow only from the cited source text — never from your own knowledge; never invent facts. Use "unverifiable" when the sources do not address the claim or are too thin — do NOT guess. "partially_supported" = true in part or with material caveats; per-source contradictions belong in evidence with stance "mixed" or "refutes". 2-6 evidence items for a decided verdict; if unverifiable, 1-2 evidence items explaining what is missing (stance "context"). Weight full pages (content_type "page") over snippets. Output the JSON object only — no markdown fences, no commentary.`;

interface VerdictShape {
  verdict?: unknown;
  verdict_confidence?: unknown;
  evidence?: unknown;
  reasoning?: unknown;
  caveats?: unknown;
}

function validateVerdict(
  raw: string,
  sources: Array<{ url: string; title: string; date: string | null }>,
):
  | {
      verdict: FactVerdict;
      confidence: "high" | "medium" | "low";
      evidence: FactEvidence[];
      reasoning: string;
      caveats: string;
    }
  | { error: string } {
  let parsed: VerdictShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as VerdictShape;
  } catch {
    return { error: "not_json" };
  }

  const verdict = typeof parsed.verdict === "string" ? parsed.verdict : "";
  if (!VERDICTS.has(verdict)) return { error: "invalid_verdict" };
  const confidence =
    parsed.verdict_confidence === "high" || parsed.verdict_confidence === "medium"
      ? parsed.verdict_confidence
      : "low";

  const reasoning =
    typeof parsed.reasoning === "string" ? parsed.reasoning.trim().slice(0, 900) : "";
  if (!reasoning) return { error: "missing_reasoning" };
  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 500) : "";

  if (!Array.isArray(parsed.evidence) || parsed.evidence.length < 1) {
    return { error: "missing_evidence" };
  }
  const evidence: FactEvidence[] = [];
  for (const ev of parsed.evidence.slice(0, 6)) {
    const e = ev as { point?: unknown; stance?: unknown; source_index?: unknown };
    const point = typeof e?.point === "string" ? e.point.trim().slice(0, 400) : "";
    const stance = typeof e?.stance === "string" && STANCES.has(e.stance) ? e.stance : "context";
    const idx = typeof e?.source_index === "number" ? Math.floor(e.source_index) : -1;
    if (!point || idx < 0 || idx >= sources.length) continue;
    evidence.push({
      point,
      stance: stance as FactEvidence["stance"],
      source_url: sources[idx].url,
      source_title: sources[idx].title,
      source_date: sources[idx].date,
    });
  }
  // Honesty floor: a decided verdict must stand on >=2 grounded evidence items;
  // unverifiable may stand on one explanatory item.
  const minEvidence = verdict === "unverifiable" ? 1 : 2;
  if (evidence.length < minEvidence) return { error: "evidence_failed_validation" };

  return { verdict: verdict as FactVerdict, confidence, evidence, reasoning, caveats };
}

async function verify(
  input: FactCheckInput,
  sources: Array<{ text: string; url: string; title: string; date: string | null; content_type: "page" | "snippet" }>,
  deadline: number,
): Promise<{
  verdict: FactVerdict;
  confidence: "high" | "medium" | "low";
  evidence: FactEvidence[];
  reasoning: string;
  caveats: string;
}> {
  const zai = await zaiHost.create();
  const sourcesBlock = sources
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");

  const userPrompt = `CLAIM TO VERIFY: ${input.claim}${
    input.context ? `\nContext/scope: ${input.context}` : ""
  }\n\nSOURCES:\n${sourcesBlock}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before verdict");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON, invalid verdict, or ungrounded evidence). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateVerdict(raw, sources);
    if (!("error" in validated)) return validated;
  }
  throw new BriefEngineError("verify", "could not produce valid verdict JSON after 2 attempts");
}

/**
 * Fact-check a claim against live web evidence. `deadline` is an epoch-ms
 * timestamp respected between phases (the route computes it from its budget).
 */
export async function generateFactCheck(
  input: FactCheckInput,
  deadline: number,
): Promise<FactCheckResult> {
  const zai: ZaiClient = await zaiHost.create();

  // Dual-query search: the claim itself, then claim + "fact check" (or context).
  const searchResults: SearchItem[] = await runWebSearches(
    {
      topic: input.claim,
      focus: input.context?.trim() ? input.context.trim() : "fact check evidence",
      recencyDays: input.recencyDays,
    },
    zai,
    deadline,
  );

  const terms = relevanceTerms(input.claim, input.context ?? "");
  const selected = selectSources(searchResults, input.maxSources, terms);
  if (selected.length < MIN_SOURCES) {
    throw new BriefEngineError("insufficient_sources", "fewer than 2 selectable sources");
  }

  const read = await readPages(selected, deadline);
  const verdict = await verify(input, read, deadline);

  return {
    ok: true,
    claim: input.claim,
    verdict: verdict.verdict,
    verdict_confidence: verdict.confidence,
    evidence: verdict.evidence,
    sources: read.map(({ text: _text, ...meta }) => meta),
    reasoning: verdict.reasoning,
    caveats: verdict.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI fact-check against live web sources retrieved at generation time; every evidence item cites its source URL. Verdicts follow ONLY from retrieved source text — thin or off-topic evidence returns 'unverifiable' rather than a guess. Sources labeled content_type=snippet are search-result extracts. Verify critical facts independently.",
  };
}
