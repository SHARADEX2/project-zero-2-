/**
 * Deep Research Dossier engine — premium tier SKU (11th, owner-directed 2026-11-22).
 *
 * What separates this from the $0.05 flagship research-brief (and justifies the
 * $1.00 price, repriced from $10.00 by owner direction 2026-12-10):
 *  1. PLANNING: an LLM pass decomposes the topic into 3-4 distinct research
 *     angles (or honors up to 4 caller-supplied aspects and complements them).
 *  2. BREADTH: one live web search PER ANGLE (up to 5 queries) and 8-14 sources
 *     read in full (vs 3-6 for the flagship).
 *  3. TWO-PASS SYNTHESIS: per-angle section drafts are written in parallel,
 *     then a final cross-cutting pass weaves them into an executive summary,
 *     cross-cutting themes, contradictions/open questions, and an outlook.
 *  4. METHOD TRANSPARENCY: the response carries a `methodology` field stating
 *     exactly which phases ran, how many sources were full pages vs snippets,
 *     and which angles were dropped (if any) — so the premium claim is
 *     auditable by the buyer.
 *
 * Honesty rules baked in (identical contract to the flagship):
 *  - Every finding in every section carries the URL of the source it came from.
 *  - The synthesis LLMs may ONLY use the extracted source texts — no free-form
 *    hallucination channel; thin coverage surfaces as honest labels, never as
 *    invented facts.
 *  - Confidence is capped at "medium" when more than half the evidence base is
 *    snippet-level (search-result extracts rather than full page reads).
 *  - On any upstream failure the engine throws — the route returns >=400 and
 *    the x402 middleware never settles (a $1 call is never charged for a
 *    failed dossier).
 *
 * z-ai-web-dev-sdk is used server-side only (never imported into client code).
 */
import zaiHost from "@/lib/zai";
import {
  relevanceTerms,
  readPages,
  selectSources,
  withTimeout,
  type FactSource,
  type SearchItem,
} from "./research-brief";

/* ------------------------------------------------------------------ types */

export interface DeepDossierInput {
  topic: string; // 10..200 chars
  focus?: string; // <=300 chars
  aspects?: string[]; // 1..4 caller-supplied research angles, each 6..80 chars
  maxSources: number; // 8..14
  recencyDays: number; // 0 | 7 | 30 | 90 | 365
}

export interface DossierFinding {
  point: string;
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface DossierSection {
  angle: string;
  synthesis: string;
  findings: DossierFinding[];
}

export interface DossierTheme {
  theme: string;
  detail: string;
  source_urls: string[];
}

export interface DossierSourceMeta {
  url: string;
  title: string;
  date: string | null;
  retrieved_at: string;
  content_type: "page" | "snippet";
}

export interface DeepDossierResult {
  ok: true;
  service: "deep-dossier";
  topic: string;
  research_angles: string[];
  executive_summary: string;
  sections: DossierSection[];
  cross_cutting_themes: DossierTheme[];
  contradictions: string[];
  open_questions: string[];
  outlook: string;
  sources: DossierSourceMeta[];
  confidence: "high" | "medium" | "low";
  caveats: string;
  methodology: string;
  generated_at: string;
  disclosure: string;
}

export class DossierEngineError extends Error {
  constructor(
    public stage:
      | "plan"
      | "search"
      | "read"
      | "sections"
      | "final"
      | "timeout"
      | "insufficient_sources",
    message: string,
  ) {
    super(message);
    this.name = "DossierEngineError";
  }
}

/* ------------------------------------------------------------------ config */

const SEARCH_NUM = 10; // results requested per angle query
const SEARCH_TIMEOUT_MS = 15_000;
const PLAN_LLM_TIMEOUT_MS = 45_000;
const SECTION_LLM_TIMEOUT_MS = 90_000;
const FINAL_LLM_TIMEOUT_MS = 90_000;
/** Per-source text budget for LLM prompts (14 sources x 3500 chars stays prompt-safe). */
const PER_SOURCE_PROMPT_CHARS = 3_500;
const MIN_SOURCES = 6; // a $1 dossier must read at least 6 usable sources
const MIN_SECTIONS = 2; // ... and deliver at least 2 angle sections
const MAX_ANGLES = 4;

/* ------------------------------------------------------------------ phase 1: plan */

export type ZaiClient = Awaited<ReturnType<typeof zaiHost.create>>;

const PLAN_PROMPT = `You are a research planner for deep-research dossiers. Given a research topic (and optional focus / caller-supplied angles), output ONLY a JSON object:
{"angles": ["<search-engine-ready query, 8-25 words>", "..."]}
Rules: exactly 3-4 angles. Each angle must be a DISTINCT research dimension (e.g. market landscape, technology/architecture, economics/pricing, regulation, competition, adoption metrics, risks/outlook) chosen for maximum coverage of the topic. Never produce near-duplicates. Never answer the topic — only decompose it. Output the JSON object only — no markdown fences, no commentary.`;

function deterministicAngles(input: DeepDossierInput): string[] {
  const base = [input.topic];
  if (input.focus && input.focus.trim()) base.push(`${input.topic} ${input.focus.trim()}`);
  base.push(`${input.topic} analysis and key data`);
  base.push(`${input.topic} outlook and risks`);
  return base.slice(0, MAX_ANGLES);
}

function validAngle(a: unknown): string | null {
  if (typeof a !== "string") return null;
  const t = a.trim().replace(/\s+/g, " ");
  if (t.length < 8 || t.length > 160) return null;
  return t;
}

async function planAngles(
  input: DeepDossierInput,
  zai: ZaiClient,
  deadline: number,
): Promise<{ angles: string[]; planner: "llm" | "fallback" }> {
  const userAspects = (input.aspects ?? [])
    .map((a) => a.trim())
    .filter((a) => a.length >= 6)
    .slice(0, MAX_ANGLES);

  const userPrompt = `Research topic: ${input.topic}${
    input.focus ? `\nFocus/angle: ${input.focus}` : ""
  }${
    userAspects.length
      ? `\nCaller-supplied angles to honor (keep these, add complementary ones up to 4 total): ${userAspects
          .map((a, i) => `\n${i + 1}. ${a}`)
          .join("")}`
      : ""
  }`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new DossierEngineError("timeout", "deadline before plan");
    try {
      const completion = (await withTimeout(
        zai.chat.completions.create({
          messages: [
            { role: "assistant", content: PLAN_PROMPT },
            {
              role: "user",
              content:
                attempt === 1
                  ? userPrompt
                  : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or bad angles). Reply with the JSON object ONLY.`,
            },
          ],
          thinking: { type: "disabled" },
        }) as never,
        PLAN_LLM_TIMEOUT_MS,
        "plan-llm",
      )) as unknown as { choices?: { message?: { content?: string } }[] };
      const raw = completion?.choices?.[0]?.message?.content ?? "";
      const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      const parsed = JSON.parse(trimmed) as { angles?: unknown };
      if (!Array.isArray(parsed.angles)) continue;
      const seen = new Set<string>();
      const angles: string[] = [];
      for (const a of parsed.angles) {
        const v = validAngle(a);
        if (!v) continue;
        const key = v.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        angles.push(v);
        if (angles.length >= MAX_ANGLES) break;
      }
      if (angles.length >= 2) return { angles, planner: "llm" };
    } catch {
      /* retry, then fallback */
    }
  }
  // Deterministic fallback — honest, still multi-angle. Caller honors user aspects first.
  const angles = [...userAspects, ...deterministicAngles(input)]
    .filter((a, i, arr) => arr.findIndex((b) => b.toLowerCase() === a.toLowerCase()) === i)
    .slice(0, MAX_ANGLES);
  return { angles, planner: "fallback" };
}

/* ------------------------------------------------------------------ phase 2: search */

async function searchPerAngle(
  angles: string[],
  recencyDays: number,
  zai: ZaiClient,
  deadline: number,
): Promise<SearchItem[]> {
  const all: SearchItem[] = [];
  for (const q of angles) {
    if (Date.now() > deadline) throw new DossierEngineError("timeout", "deadline before search");
    try {
      const args =
        recencyDays > 0
          ? { query: q, num: SEARCH_NUM, recency_days: recencyDays }
          : { query: q, num: SEARCH_NUM };
      const res = (await withTimeout(
        zai.functions.invoke("web_search" as never, args as never) as never,
        SEARCH_TIMEOUT_MS,
        "search",
      )) as unknown as SearchItem[];
      if (Array.isArray(res)) all.push(...res.filter((r) => r && typeof r.url === "string"));
    } catch {
      // one failed angle query is survivable if others returned results
    }
  }
  if (all.length === 0) throw new DossierEngineError("search", "no search results from any angle");
  return all;
}

/* -------------------------------------------- phase 2b: redirect resolution */

/**
 * Premium-tier source hygiene (NA-142 candidate improvement, applied here first):
 * the search backend sometimes returns google.com/goto?... redirect URLs instead
 * of the target article. They cannot be read as pages and make weak citations.
 * Resolve each by following the redirect to the FINAL url; unresolvable ones are
 * kept only as tail-end reserve candidates (honest snippet fallback still applies
 * downstream — they are real search results, just indirect).
 */
function isRedirectUrl(u: string): boolean {
  try {
    const p = new URL(u);
    if (p.protocol !== "http:" && p.protocol !== "https:") return true;
    if ((p.host === "www.google.com" || p.host === "google.com") &&
        (p.pathname === "/goto" || p.pathname === "/url" || p.pathname === "/imgres")) return true;
    return false;
  } catch {
    return true;
  }
}

async function resolveRedirects(
  items: SearchItem[],
  deadline: number,
): Promise<{ resolved: SearchItem[]; reserve: SearchItem[] }> {
  const resolved: SearchItem[] = [];
  const reserve: SearchItem[] = [];
  // Batches of 3, 8s per resolution — bounded and deadline-aware.
  for (let i = 0; i < items.length; i += 3) {
    if (Date.now() > deadline) {
      reserve.push(...items.slice(i));
      break;
    }
    const batch = items.slice(i, i + 3);
    const settled = await Promise.allSettled(
      batch.map(async (it): Promise<SearchItem | null> => {
        if (!isRedirectUrl(it.url)) return it;
        try {
          const res = await fetch(it.url, {
            redirect: "follow",
            signal: AbortSignal.timeout(8_000),
            headers: { "User-Agent": "Mozilla/5.0 (compatible; dossier-bot/1.0)" },
          });
          const finalUrl = res.url;
          if (finalUrl && !isRedirectUrl(finalUrl) && finalUrl !== it.url) {
            return { ...it, url: finalUrl };
          }
        } catch {
          /* unresolvable */
        }
        return null;
      }),
    );
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      if (r.status === "fulfilled" && r.value) resolved.push(r.value);
      else reserve.push(batch[j]); // null = unresolvable redirect -> reserve
    }
  }
  return { resolved, reserve };
}

/* ------------------------------------------------------- phase 4: section drafts */

interface SectionDraft {
  angle: string;
  synthesis: string;
  findings: DossierFinding[];
  angleConfidence: "high" | "medium" | "low";
}

function sourcesBlock(sources: FactSource[]): string {
  return sources
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text.slice(0, PER_SOURCE_PROMPT_CHARS)}`,
    )
    .join("\n\n---\n\n");
}

function validateSectionDraft(
  raw: string,
  sources: FactSource[],
): { synthesis: string; findings: DossierFinding[]; angleConfidence: "high" | "medium" | "low" } | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: {
    synthesis?: unknown;
    findings?: unknown;
    angle_confidence?: unknown;
  };
  try {
    parsed = JSON.parse(trimmed) as typeof parsed;
  } catch {
    return null;
  }
  const synthesis = typeof parsed.synthesis === "string" ? parsed.synthesis.trim().slice(0, 2200) : "";
  if (!synthesis) return null;

  const conf = parsed.angle_confidence;
  const angleConfidence: "high" | "medium" | "low" =
    conf === "high" || conf === "medium" || conf === "low" ? conf : "low";

  if (!Array.isArray(parsed.findings)) return null;
  const findings: DossierFinding[] = [];
  for (const f of parsed.findings.slice(0, 8)) {
    const item = f as { point?: unknown; source_index?: unknown };
    const point = typeof item?.point === "string" ? item.point.trim().slice(0, 700) : "";
    const idx = typeof item?.source_index === "number" ? Math.floor(item.source_index) : -1;
    if (!point || idx < 0 || idx >= sources.length) continue;
    findings.push({
      point,
      source_url: sources[idx].url,
      source_title: sources[idx].title,
      source_date: sources[idx].date,
    });
  }
  if (findings.length < 2) return null;
  return { synthesis, findings, angleConfidence };
}

const SECTION_PROMPT = `You are a senior research analyst writing ONE section of a deep-research dossier. You receive numbered web sources (title, url, date, content_type, extracted text), the overall topic, and YOUR angle. Produce ONLY a JSON object:
{"synthesis": "<=180 words of analytic prose for this angle, grounded in the sources",
 "findings": [{"point": "<=50 words, one concrete fact/insight FROM THE SOURCES", "source_index": <0-based index into the numbered sources>}],
 "angle_confidence": "high" | "medium" | "low"}
Rules: 3-6 findings. Every point MUST be supported by the cited source text — never invent facts. Sources with content_type "snippet" are short search-result extracts: use them, but weight them less than full pages. If this angle has thin or off-topic coverage in the sources, say so inside the synthesis and lower angle_confidence. Output the JSON object only — no markdown fences, no commentary.`;

/** Milliseconds backoff after a failed LLM attempt (429-tolerant, attempt 1-based). */
function backoffMs(attempt: number): number {
  return attempt === 1 ? 2_500 : attempt === 2 ? 5_000 : 9_000;
}

async function draftSection(
  input: DeepDossierInput,
  angle: string,
  sources: FactSource[],
  zai: ZaiClient,
  deadline: number,
): Promise<SectionDraft | null> {
  const userPrompt = `Overall research topic: ${input.topic}${
    input.focus ? `\nOverall focus: ${input.focus}` : ""
  }\nYOUR ANGLE (write this section about it): ${angle}\n\nSOURCES:\n${sourcesBlock(sources)}`;

  // 3 attempts with backoff: the free SDK chat lane rate-limits bursts (429),
  // so drafts are also STAGGERED by the concurrency-limited runner below.
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (Date.now() > deadline) return null; // out of budget -> drop this section honestly
    if (attempt > 1) {
      await new Promise((r) => setTimeout(r, backoffMs(attempt - 1)));
    }
    try {
      const completion = (await withTimeout(
        zai.chat.completions.create({
          messages: [
            { role: "assistant", content: SECTION_PROMPT },
            {
              role: "user",
              content:
                attempt === 1
                  ? userPrompt
                  : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or missing fields). Reply with the JSON object ONLY.`,
            },
          ],
          thinking: { type: "disabled" },
        }) as never,
        SECTION_LLM_TIMEOUT_MS,
        "section-llm",
      )) as unknown as { choices?: { message?: { content?: string } }[] };
      const raw = completion?.choices?.[0]?.message?.content ?? "";
      if (!raw) continue;
      const validated = validateSectionDraft(raw, sources);
      if (validated) {
        return { angle, ...validated };
      }
    } catch {
      /* backoff and retry */
    }
  }
  return null;
}

/** Run async tasks with a hard concurrency cap, preserving input order. */
async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/* ------------------------------------------------------- phase 5: final weave */

interface FinalWeave {
  executive_summary: string;
  themes: DossierTheme[];
  contradictions: string[];
  open_questions: string[];
  outlook: string;
  confidence: "high" | "medium" | "low";
  caveats: string;
}

function validateFinalWeave(
  raw: string,
  sources: FactSource[],
): FinalWeave | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: {
    executive_summary?: unknown;
    cross_cutting_themes?: unknown;
    contradictions?: unknown;
    open_questions?: unknown;
    outlook?: unknown;
    confidence?: unknown;
    caveats?: unknown;
  };
  try {
    parsed = JSON.parse(trimmed) as typeof parsed;
  } catch {
    return null;
  }

  const executiveSummary =
    typeof parsed.executive_summary === "string"
      ? parsed.executive_summary.trim().slice(0, 2400)
      : "";
  if (!executiveSummary) return null;

  const outlook = typeof parsed.outlook === "string" ? parsed.outlook.trim().slice(0, 1600) : "";
  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 700) : "";

  const conf = parsed.confidence;
  let confidence: "high" | "medium" | "low" =
    conf === "high" || conf === "medium" || conf === "low" ? conf : "low";

  const themes: DossierTheme[] = [];
  if (Array.isArray(parsed.cross_cutting_themes)) {
    for (const t of parsed.cross_cutting_themes.slice(0, 4)) {
      const th = t as { theme?: unknown; detail?: unknown; source_indexes?: unknown };
      const theme = typeof th?.theme === "string" ? th.theme.trim().slice(0, 160) : "";
      const detail = typeof th?.detail === "string" ? th.detail.trim().slice(0, 700) : "";
      if (!theme || !detail) continue;
      const urls: string[] = [];
      if (Array.isArray(th?.source_indexes)) {
        for (const si of th.source_indexes.slice(0, 6)) {
          const idx = typeof si === "number" ? Math.floor(si) : -1;
          if (idx >= 0 && idx < sources.length && !urls.includes(sources[idx].url)) {
            urls.push(sources[idx].url);
          }
        }
      }
      themes.push({ theme, detail, source_urls: urls });
    }
  }

  const strList = (v: unknown, cap: number, itemCap: number): string[] => {
    if (!Array.isArray(v)) return [];
    const out: string[] = [];
    for (const item of v.slice(0, cap)) {
      if (typeof item === "string" && item.trim()) out.push(item.trim().slice(0, itemCap));
    }
    return out;
  };
  const contradictions = strList(parsed.contradictions, 5, 600);
  const openQuestions = strList(parsed.open_questions, 5, 400);

  // Honesty cap: a majority-snippet evidence base can never claim high confidence.
  const snippetShare =
    sources.filter((s) => s.content_type === "snippet").length / sources.length;
  if (snippetShare > 0.5 && confidence === "high") confidence = "medium";

  return { executiveSummary, themes, contradictions, openQuestions, outlook, confidence, caveats };
}

const FINAL_PROMPT = `You are the lead editor finalizing a deep-research dossier. You receive the per-angle section drafts (each with its findings and cited source URLs/titles) written by analysts from live web sources. Produce ONLY a JSON object:
{"executive_summary": "<=200 words synthesizing what the FULL evidence base says, decision-ready",
 "cross_cutting_themes": [{"theme": "<=12 words", "detail": "<=70 words", "source_indexes": [<0-based index into the numbered sources below>]}],
 "contradictions": ["<=50 words each: where sources conflict, naming the conflicting sources"],
 "open_questions": ["<=30 words each: what the evidence base could NOT answer"],
 "outlook": "<=120 words: where this topic goes next per the sources",
 "confidence": "high" | "medium" | "low",
 "caveats": "<=80 words: gaps, staleness, source-quality notes"}
Rules: 2-4 cross_cutting_themes (patterns that span multiple angles — NOT a repeat of one section). Every theme's source_indexes must reference sources that actually support it. Never invent facts beyond the section drafts. If the drafts conflict, surface it in contradictions. Output the JSON object only — no markdown fences, no commentary.`;

async function weaveFinal(
  input: DeepDossierInput,
  drafts: SectionDraft[],
  sources: FactSource[],
  zai: ZaiClient,
  deadline: number,
): Promise<FinalWeave> {
  const numberedSources = sources
    .map((s, i) => `[${i}] ${s.title} — ${s.url} (${s.content_type})`)
    .join("\n");
  const draftsBlock = drafts
    .map(
      (d, i) =>
        `## Section ${i + 1} — angle: ${d.angle}\nAngle confidence: ${d.angleConfidence}\nSynthesis: ${d.synthesis}\nFindings:\n${d.findings
          .map((f) => `- ${f.point} [source: ${f.source_title} — ${f.source_url}]`)
          .join("\n")}`,
    )
    .join("\n\n");

  const userPrompt = `Research topic: ${input.topic}${
    input.focus ? `\nFocus: ${input.focus}` : ""
  }\n\nSECTION DRAFTS:\n${draftsBlock}\n\nNUMBERED SOURCES (for source_indexes in themes):\n${numberedSources}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (Date.now() > deadline) throw new DossierEngineError("timeout", "deadline before final weave");
    if (attempt > 1) {
      await new Promise((r) => setTimeout(r, backoffMs(attempt - 1)));
    }
    try {
      const completion = (await withTimeout(
        zai.chat.completions.create({
          messages: [
            { role: "assistant", content: FINAL_PROMPT },
            {
              role: "user",
              content:
                attempt === 1
                  ? userPrompt
                  : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or missing fields). Reply with the JSON object ONLY.`,
            },
          ],
          thinking: { type: "disabled" },
        }) as never,
        FINAL_LLM_TIMEOUT_MS,
        "final-llm",
      )) as unknown as { choices?: { message?: { content?: string } }[] };
      const raw = completion?.choices?.[0]?.message?.content ?? "";
      if (!raw) continue;
      const validated = validateFinalWeave(raw, sources);
      if (validated) return validated;
    } catch {
      /* retry (3 attempts total on the premium final pass) */
    }
  }
  throw new DossierEngineError("final", "could not produce a valid final weave after 3 attempts");
}

/* -------------------------------------------------------------- public API */

/**
 * Generate a deep research dossier. `deadline` is an epoch-ms timestamp the
 * engine respects between phases (the route computes it from its total budget).
 * Throws DossierEngineError on any phase failure — the caller maps that to a
 * >=400 response so the buyer is never charged for a failed dossier.
 */
export async function generateDeepDossier(
  input: DeepDossierInput,
  deadline: number,
): Promise<DeepDossierResult> {
  const t0 = Date.now();

  /* phase 1 — plan angles */
  const planZai = await zaiHost.create();
  const { angles, planner } = await planAngles(input, planZai, deadline);

  /* phase 2 — one search per angle */
  const searchZai = await zaiHost.create();
  const searchResults = await searchPerAngle(angles, input.recencyDays, searchZai, deadline);

  /* phase 2b — premium source hygiene: resolve google.com/goto redirect URLs
     to their final targets (NA-142 improvement applied to the premium tier);
     unresolvable redirects demote to reserve candidates. */
  const { resolved, reserve } = await resolveRedirects(searchResults, deadline);
  const candidatePool = [...resolved, ...reserve];
  if (resolved.length === 0) {
    throw new DossierEngineError(
      "search",
      "no direct (non-redirect) source URLs resolved from any angle",
    );
  }

  /* phase 3 — select sources (reuses the flagship's scored, diversity-aware selector) */
  const terms = relevanceTerms(input.topic, input.focus ?? "", ...angles);
  const selected = selectSources(candidatePool, input.maxSources, terms);
  if (selected.length < MIN_SOURCES) {
    throw new DossierEngineError(
      "insufficient_sources",
      `only ${selected.length} selectable source(s) — a $1 dossier requires ${MIN_SOURCES}+`,
    );
  }

  /* phase 4 — read in full (concurrency 2, snippet fallback, honesty-labeled) */
  const read = await readPages(selected, deadline);
  if (read.length < MIN_SOURCES) {
    throw new DossierEngineError(
      "insufficient_sources",
      `only ${read.length} readable source(s) — a $1 dossier requires ${MIN_SOURCES}+`,
    );
  }

  /* phase 5 — per-angle section drafts (concurrency-limited + 429 backoff;
     dropped sections are honest and noted in the methodology) */
  const sectionZai = await zaiHost.create();
  const drafts = (
    await runLimited(
      angles.map((angle) => () => draftSection(input, angle, read, sectionZai, deadline)),
      2,
    )
  ).filter((d): d is SectionDraft => d !== null);
  if (drafts.length < MIN_SECTIONS) {
    throw new DossierEngineError(
      "sections",
      `only ${drafts.length} section draft(s) survived validation — a dossier requires ${MIN_SECTIONS}+`,
    );
  }

  /* phase 6 — final cross-cutting weave */
  const finalZai = await zaiHost.create();
  const weave = await weaveFinal(input, drafts, read, finalZai, deadline);

  /* assemble — with a fully auditable methodology line */
  const fullPages = read.filter((s) => s.content_type === "page").length;
  const snippetPages = read.length - fullPages;
  const droppedAngles = angles.length - drafts.length;
  const elapsedS = ((Date.now() - t0) / 1000).toFixed(1);
  const methodology = [
    `Deep dossier pipeline: ${planner === "llm" ? "LLM-planned" : "deterministic-fallback"} ${angles.length} research angle(s)`,
    `${angles.length} live web search(es) (one per angle, ${input.recencyDays > 0 ? `${input.recencyDays}-day recency window` : "no recency filter"}) with redirect-URL resolution`,
    `${read.length} sources ingested (${fullPages} full page reads, ${snippetPages} search-snippet fallbacks)`,
    `${drafts.length} angle sections synthesized${droppedAngles > 0 ? ` (${droppedAngles} dropped on validation/budget — not padded)` : ""}`,
    `final cross-cutting weave pass completed`,
    `total wall time ${elapsedS}s`,
  ].join("; ");

  const snippetShare = snippetPages / read.length;
  const confidence: "high" | "medium" | "low" =
    snippetShare > 0.5 && weave.confidence === "high" ? "medium" : weave.confidence;

  return {
    ok: true,
    service: "deep-dossier",
    topic: input.topic,
    research_angles: angles,
    executive_summary: weave.executiveSummary,
    sections: drafts.map((d) => ({
      angle: d.angle,
      synthesis: d.synthesis,
      findings: d.findings,
    })),
    cross_cutting_themes: weave.themes,
    contradictions: weave.contradictions,
    open_questions: weave.openQuestions,
    outlook: weave.outlook,
    sources: read.map(({ text: _text, ...meta }) => ({
      ...meta,
      content_type: meta.content_type as "page" | "snippet",
    })),
    confidence,
    caveats: weave.caveats,
    methodology,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI-synthesized from live web sources retrieved at generation time. Multi-angle pipeline: planned research angles, per-angle searches, full-page reads with snippet fallback, per-angle section drafts, and a final cross-cutting pass. Every finding cites its source URL; sources labeled content_type=snippet are search-result extracts (full page read unavailable). The methodology field states exactly what ran. Verify critical facts independently.",
  };
}
