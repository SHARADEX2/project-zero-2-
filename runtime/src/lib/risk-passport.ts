/**
 * risk-passport engine (18th SKU, s367-us — owner directive "build every
 * potential SKUs right now with top quality"). POST /api/x402/risk-passport
 *   Body: { "subject": string 3..200 chars (required — crypto contract
 *           address, token, project, domain, or handle to screen),
 *           "context"?: string <=200 chars (optional scope, e.g. "before
 *           sending funds" or "counterparty due diligence") }
 *
 * READY-TO-ACT risk screening for the mid-band niche the s366 market analysis
 * found EMPTY ($0.01-0.05 "composed, ready-to-act answers — screeners,
 * rankings, risk passports" — exactly our product class). Adversarial dual
 * search (red-flag pass + legitimacy pass), 3-6 sources read, structured
 * verdict with severity-tagged signals the buyer agent can branch on.
 *
 * HONESTY CONTRACT (the heart of this SKU): the verdict can only be one of
 * elevated_caution | no_public_red_flags_found | insufficient_data — and
 * "no_public_red_flags_found" is FORBIDDEN unless >=2 full page reads backed
 * it (snippet-only evidence forces insufficient_data). checks_performed is
 * built by the ENGINE from what actually ran (real queries, real counts) —
 * the LLM never gets to claim checks that did not happen. what_this_is_not
 * is a hard-coded disclaimer: this is public-web research, NOT AML/KYC
 * compliance screening, not legal advice, and absence of public red flags
 * does not imply safety. Every signal cites its source URL.
 */
import zaiHost from "@/lib/zai";
import {
  readPages,
  relevanceTerms,
  runWebSearches,
  selectSources,
  withTimeout,
  type FactSource,
  type SearchItem,
  type ZaiClient,
} from "@/lib/research-brief";

export interface RiskPassportInput {
  subject: string;
  context?: string;
}

export type RiskVerdict = "elevated_caution" | "no_public_red_flags_found" | "insufficient_data";

export interface RiskSignal {
  signal: string;
  severity: "high" | "medium" | "low" | "info";
  basis: string;
  source_url: string;
  source_title: string;
}

export interface RiskPassportResult {
  ok: true;
  subject: string;
  verdict: RiskVerdict;
  confidence: "high" | "medium" | "low";
  risk_signals: RiskSignal[];
  checks_performed: string[];
  what_this_is_not: string;
  sources: Array<{
    url: string;
    title: string;
    date: string | null;
    retrieved_at: string;
    content_type: "page" | "snippet";
  }>;
  caveats: string;
  generated_at: string;
  disclosure: string;
}

export class RiskEngineError extends Error {
  constructor(
    public stage: "search" | "read" | "synthesize" | "timeout" | "insufficient_sources",
    message: string,
  ) {
    super(message);
    this.name = "RiskEngineError";
  }
}

const LLM_TIMEOUT_MS = 60_000;
const MIN_SOURCES = 3;
const MAX_SOURCES = 6;

const VERDICTS = new Set<RiskVerdict>([
  "elevated_caution",
  "no_public_red_flags_found",
  "insufficient_data",
]);

const WHAT_THIS_IS_NOT =
  "Public-web research at a point in time — NOT AML/KYC/OFAC compliance screening, not legal or financial advice, not an audit, and not a guarantee of safety. 'no_public_red_flags_found' means exactly that: the sources retrieved during this check did not publicly allege fraud; it does not imply the subject is safe, legitimate, or solvent. Newer undisclosed issues may exist. Use as one input among several, never as sole justification for moving funds.";

const SYSTEM_PROMPT = `You are a risk-screening engine for AI agents deciding whether to interact with a subject (a crypto contract/address/token/project, domain, or handle). You receive the subject and a numbered set of live web sources from an adversarial search (red-flag-seeking AND legitimacy-seeking queries). Output ONLY a JSON object with this exact shape:
{"verdict": "elevated_caution" | "no_public_red_flags_found" | "insufficient_data",
 "confidence": "high" | "medium" | "low",
 "risk_signals": [{"signal": "<=20 words naming the specific signal", "severity": "high" | "medium" | "low" | "info", "basis": "<=35 words: what the source actually says that grounds the signal", "source_index": 0}],
 "caveats": "<=80 words: what could NOT be checked from these sources"}
Rules:
- Ground EVERY risk_signal in a source via valid source_index; signals without grounding are forbidden.
- Use severity "high" for alleged scams/rugs/drains/exploits/phishing, "medium" for unresolved disputes/unaudited claims/opacity, "low" for minor concerns, "info" for neutral context.
- verdict "elevated_caution" requires at least one high or medium severity signal.
- verdict "no_public_red_flags_found" only if you examined the sources and found no public fraud allegations — say it that narrowly, never as an endorsement.
- verdict "insufficient_data" is the honest answer when sources are thin, off-topic, or ambiguous about WHICH entity the subject is.
- Never invent incidents, dates, or amounts. If sources conflict, reflect it in caveats.
Output the JSON object only — no markdown fences, no commentary.`;

interface PassportShape {
  verdict?: unknown;
  confidence?: unknown;
  risk_signals?: unknown;
  caveats?: unknown;
}

function indexIn(i: unknown, max: number): number {
  return typeof i === "number" && Number.isInteger(i) && i >= 0 && i < max ? i : -1;
}

function validatePassport(
  raw: string,
  read: FactSource[],
): {
  verdict: RiskVerdict;
  confidence: "high" | "medium" | "low";
  riskSignals: RiskSignal[];
  caveats: string;
} | { error: string } {
  let parsed: PassportShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as PassportShape;
  } catch {
    return { error: "not_json" };
  }

  const verdict = typeof parsed.verdict === "string" ? parsed.verdict : "";
  if (!VERDICTS.has(verdict as RiskVerdict)) return { error: "invalid_verdict" };
  // Annotation required: a bare `let` widens the literal union to string.
  let confidence: "high" | "medium" | "low" =
    parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";

  const riskSignals: RiskSignal[] = [];
  if (Array.isArray(parsed.risk_signals)) {
    for (const s of parsed.risk_signals.slice(0, 6)) {
      const item = s as {
        signal?: unknown;
        severity?: unknown;
        basis?: unknown;
        source_index?: unknown;
      };
      const signal = typeof item?.signal === "string" ? item.signal.trim().slice(0, 250) : "";
      const basis = typeof item?.basis === "string" ? item.basis.trim().slice(0, 400) : "";
      const severity =
        item?.severity === "high" || item?.severity === "medium" || item?.severity === "low" || item?.severity === "info"
          ? item.severity
          : "info";
      const idx = indexIn(item?.source_index, read.length);
      if (!signal || !basis || idx < 0) continue;
      riskSignals.push({
        signal,
        severity,
        basis,
        source_url: read[idx].url,
        source_title: read[idx].title,
      });
    }
  }

  // Honesty floor 1: an elevated_caution verdict must stand on >=1 grounded
  // high/medium signal.
  if (
    verdict === "elevated_caution" &&
    !riskSignals.some((r) => r.severity === "high" || r.severity === "medium")
  ) {
    return { error: "ungrounded_caution" };
  }

  // Honesty floor 2 (engine-enforced, stronger than the prompt): "no red
  // flags" requires >=2 FULL page reads. Snippet-majority evidence cannot
  // carry a clean bill — force insufficient_data instead.
  const fullPages = read.filter((s) => s.content_type === "page").length;
  let finalVerdict = verdict as RiskVerdict;
  if (finalVerdict === "no_public_red_flags_found" && fullPages < 2) {
    finalVerdict = "insufficient_data";
  }

  // Honesty floor 3: snippet-majority evidence caps confidence at medium.
  if (fullPages < 2 && confidence === "high") confidence = "medium";

  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 500) : "";

  return { verdict: finalVerdict, confidence, riskSignals, caveats };
}

/**
 * Screen one subject against live public-web evidence. `deadline` is an
 * epoch-ms timestamp respected between phases (the route computes it from
 * its budget).
 */
export async function generateRiskPassport(
  input: RiskPassportInput,
  deadline: number,
): Promise<RiskPassportResult> {
  const zai: ZaiClient = await zaiHost.create();
  if (Date.now() > deadline) throw new RiskEngineError("timeout", "deadline before search");

  // Adversarial dual pass: seek red flags, then seek legitimacy context.
  const [redFlags, legitimacy] = await Promise.all([
    runWebSearches(
      {
        topic: input.subject,
        focus: "scam fraud rug pull hack exploit warning alert phishing",
        recencyDays: 0,
      },
      zai,
      deadline,
    ),
    runWebSearches(
      {
        topic: input.subject,
        focus: input.context?.trim() || "audit review legitimacy team background",
        recencyDays: 0,
      },
      zai,
      deadline,
    ),
  ]);

  const merged = new Map<string, SearchItem>();
  for (const it of [...redFlags, ...legitimacy]) {
    if (!merged.has(it.url)) merged.set(it.url, it);
  }
  if (merged.size === 0) throw new RiskEngineError("search", "no search results from any query");

  const terms = relevanceTerms(input.subject, input.context ?? "");
  const selected = selectSources([...merged.values()], MAX_SOURCES, terms);
  if (selected.length < MIN_SOURCES) {
    throw new RiskEngineError("insufficient_sources", `fewer than ${MIN_SOURCES} selectable sources`);
  }

  const read = await readPages(selected, deadline);
  if (read.length < MIN_SOURCES) {
    throw new RiskEngineError("insufficient_sources", `only ${read.length} usable source(s)`);
  }

  const sourcesBlock = read
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");
  const userPrompt = `SUBJECT TO SCREEN: ${input.subject}${
    input.context ? `\nScreening context: ${input.context}` : ""
  }\n\nSOURCES (from adversarial search: red-flag-seeking and legitimacy-seeking queries):\n${sourcesBlock}`;

  let passport: ReturnType<typeof validatePassport> | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new RiskEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON, invalid verdict, or ungrounded signals). Reply with the JSON object ONLY, every signal carrying a valid source_index.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validatePassport(raw, read);
    if (!("error" in validated)) {
      passport = validated;
      break;
    }
  }
  if (!passport || "error" in passport) {
    throw new RiskEngineError("synthesize", "could not produce a grounded screening after 2 attempts");
  }

  // checks_performed is ENGINE-BUILT from what actually ran — deterministic
  // honesty; the LLM never claims checks that did not happen.
  const checksPerformed = [
    `Adversarial live web search pass 1 (red-flag-seeking): query "${input.subject} scam fraud rug pull hack exploit warning alert phishing"`,
    `Adversarial live web search pass 2 (legitimacy-seeking): query "${input.subject} ${input.context?.trim() || "audit review legitimacy team background"}"`,
    `${selected.length} sources selected from ${merged.size} unique search results`,
    `${read.length} sources read (${read.filter((s) => s.content_type === "page").length} full pages, ${read.filter((s) => s.content_type === "snippet").length} snippet-tier)`,
    "LLM screening with per-signal source grounding and severity assignment",
  ];

  return {
    ok: true,
    subject: input.subject,
    verdict: passport.verdict,
    confidence: passport.confidence,
    risk_signals: passport.riskSignals,
    checks_performed: checksPerformed,
    what_this_is_not: WHAT_THIS_IS_NOT,
    sources: read.map(({ text: _text, ...meta }) => meta),
    caveats: passport.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI risk screening against live public web sources retrieved at generation time; every risk signal cites its source URL. The verdict is a narrow statement about what public sources allege (or do not), enforced by engine-side honesty floors (no_public_red_flags_found requires >=2 full page reads; snippet-only evidence downgrades to insufficient_data). This is not compliance screening and not a safety guarantee.",
  };
}
