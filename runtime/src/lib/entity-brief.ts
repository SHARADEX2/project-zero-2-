/**
 * entity-brief engine (19th SKU, s367-us — owner directive "build every
 * potential SKUs right now with top quality"). POST /api/x402/entity-brief
 *   Body: { "entity": string 3..120 chars (required — company, project,
 *           protocol, product, org, or public figure),
 *           "focus"?: string <=200 chars (optional angle, e.g. "funding and
 *           team" or "tokenomics") }
 *
 * PUBLIC-SOURCE entity enrichment — the lane with the highest observed
 * willingness to pay in the x402 market (person/entity enrichment at $0.28;
 * stableenrich.dev ~$940/mo proxying premium data APIs — s366 analysis).
 * Priced at $0.25, just under the observed anchor, with a managed-research
 * engine instead of resold PII: two search passes (identity + recent signals),
 * 4-8 sources read in full, LLM synthesis into a structured, cited profile.
 *
 * HONESTY CONTRACT: public web sources only, retrieved at call time. Every
 * key fact / timeline entry / signal cites a source URL from the read set.
 * Ambiguity is first-class output (ambiguous names get an ambiguity_note, not
 * a guessed merge). No private-person dossiers: if the entity resolves to a
 * private individual with only a thin public footprint, the engine says so
 * instead of scraping deeper. Fewer than 3 usable sources = honest error,
 * never charged.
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

export interface EntityBriefInput {
  entity: string;
  focus?: string;
}

export interface EntityFact {
  fact: string;
  source_url: string;
  source_title: string;
  source_date: string | null;
}

export interface EntityTimelineItem {
  when: string;
  event: string;
  source_url: string;
}

export interface EntitySignal {
  signal: string;
  source_url: string;
}

export interface EntityBriefResult {
  ok: true;
  entity: string;
  entity_type:
    | "company"
    | "project"
    | "protocol"
    | "product"
    | "organization"
    | "public_figure"
    | "other"
    | "unclear";
  summary: string;
  aliases: string[];
  key_facts: EntityFact[];
  timeline: EntityTimelineItem[];
  recent_signals: EntitySignal[];
  ambiguity_note: string;
  confidence: "high" | "medium" | "low";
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

export class EntityEngineError extends Error {
  constructor(
    public stage: "search" | "read" | "synthesize" | "timeout" | "insufficient_sources",
    message: string,
  ) {
    super(message);
    this.name = "EntityEngineError";
  }
}

const LLM_TIMEOUT_MS = 60_000;
const MIN_SOURCES = 3;
const MAX_SOURCES = 8;

const ENTITY_TYPES = new Set([
  "company",
  "project",
  "protocol",
  "product",
  "organization",
  "public_figure",
  "other",
  "unclear",
]);

const SYSTEM_PROMPT = `You are an entity-enrichment engine for AI agents. You receive one entity name and a numbered set of live web sources. Produce a structured, machine-usable profile grounded ONLY in those sources. Output ONLY a JSON object with this exact shape:
{"entity_type": "company" | "project" | "protocol" | "product" | "organization" | "public_figure" | "other" | "unclear",
 "summary": "<=120 words: what this entity is, grounded in the sources",
 "aliases": ["known alternative names/spellings/tickers found in sources — max 6"],
 "key_facts": [{"fact": "<=40 words: one concrete, checkable fact", "source_index": 0}] ,
 "timeline": [{"when": "date or period as stated by the source", "event": "<=25 words", "source_index": 0}],
 "recent_signals": [{"signal": "<=25 words: notable recent development", "source_index": 0}],
 "ambiguity_note": "if the name matches multiple distinct entities, say which ones the sources describe and that this profile may mix them; else \"none\"",
 "confidence": "high" | "medium" | "low",
 "caveats": "<=80 words: coverage gaps, stale data, thin sourcing"}
Rules: 3-8 key_facts, each with a valid source_index. Cite the source for EVERY fact, timeline entry, and signal — facts without a source are forbidden. If sources conflict, keep both and note it in caveats. Never invent details, dates, or numbers. If the entity appears to be a private individual with no substantive public record, set confidence "low" and say so in the summary. Output the JSON object only — no markdown fences, no commentary.`;

interface ProfileShape {
  entity_type?: unknown;
  summary?: unknown;
  aliases?: unknown;
  key_facts?: unknown;
  timeline?: unknown;
  recent_signals?: unknown;
  ambiguity_note?: unknown;
  confidence?: unknown;
  caveats?: unknown;
}

function indexIn(i: unknown, max: number): number {
  return typeof i === "number" && Number.isInteger(i) && i >= 0 && i < max ? i : -1;
}

function validateProfile(
  raw: string,
  read: FactSource[],
):
  | {
      entityType: EntityBriefResult["entity_type"];
      summary: string;
      aliases: string[];
      keyFacts: EntityFact[];
      timeline: EntityTimelineItem[];
      recentSignals: EntitySignal[];
      ambiguityNote: string;
      confidence: "high" | "medium" | "low";
      caveats: string;
    }
  | { error: string } {
  let parsed: ProfileShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as ProfileShape;
  } catch {
    return { error: "not_json" };
  }

  const entityType = typeof parsed.entity_type === "string" && ENTITY_TYPES.has(parsed.entity_type)
    ? (parsed.entity_type as EntityBriefResult["entity_type"])
    : "unclear";
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 1200) : "";
  if (!summary) return { error: "missing_summary" };

  const aliases =
    Array.isArray(parsed.aliases)
      ? parsed.aliases
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim().slice(0, 80))
          .slice(0, 6)
      : [];

  if (!Array.isArray(parsed.key_facts)) return { error: "missing_key_facts" };
  const keyFacts: EntityFact[] = [];
  for (const f of parsed.key_facts.slice(0, 8)) {
    const item = f as { fact?: unknown; source_index?: unknown };
    const fact = typeof item?.fact === "string" ? item.fact.trim().slice(0, 400) : "";
    const idx = indexIn(item?.source_index, read.length);
    if (!fact || idx < 0) continue;
    keyFacts.push({
      fact,
      source_url: read[idx].url,
      source_title: read[idx].title,
      source_date: read[idx].date,
    });
  }
  // Honesty floor: a paid enrichment profile stands on >=3 grounded facts.
  if (keyFacts.length < 3) return { error: "insufficient_grounded_facts" };

  const timeline: EntityTimelineItem[] = [];
  if (Array.isArray(parsed.timeline)) {
    for (const t of parsed.timeline.slice(0, 6)) {
      const item = t as { when?: unknown; event?: unknown; source_index?: unknown };
      const when = typeof item?.when === "string" ? item.when.trim().slice(0, 60) : "";
      const event = typeof item?.event === "string" ? item.event.trim().slice(0, 250) : "";
      const idx = indexIn(item?.source_index, read.length);
      if (!when || !event || idx < 0) continue;
      timeline.push({ when, event, source_url: read[idx].url });
    }
  }

  const recentSignals: EntitySignal[] = [];
  if (Array.isArray(parsed.recent_signals)) {
    for (const s of parsed.recent_signals.slice(0, 4)) {
      const item = s as { signal?: unknown; source_index?: unknown };
      const signal = typeof item?.signal === "string" ? item.signal.trim().slice(0, 250) : "";
      const idx = indexIn(item?.source_index, read.length);
      if (!signal || idx < 0) continue;
      recentSignals.push({ signal, source_url: read[idx].url });
    }
  }

  const ambiguityNote =
    typeof parsed.ambiguity_note === "string" && parsed.ambiguity_note.trim()
      ? parsed.ambiguity_note.trim().slice(0, 400)
      : "none";

  // Annotation required: a bare `let` widens the literal union to string.
  let confidence: "high" | "medium" | "low" =
    parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";
  // Honesty rule: "high" requires >=2 full-page reads; snippet-majority
  // evidence caps confidence at medium.
  if (read.filter((s) => s.content_type === "page").length < 2 && confidence === "high") {
    confidence = "medium";
  }

  const caveats = typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 500) : "";

  return {
    entityType,
    summary,
    aliases,
    keyFacts,
    timeline,
    recentSignals,
    ambiguityNote,
    confidence,
    caveats,
  };
}

/**
 * Enrich one entity from public web sources. `deadline` is an epoch-ms
 * timestamp respected between phases (the route computes it from its budget).
 */
export async function generateEntityBrief(
  input: EntityBriefInput,
  deadline: number,
): Promise<EntityBriefResult> {
  const zai: ZaiClient = await zaiHost.create();
  if (Date.now() > deadline) throw new EntityEngineError("timeout", "deadline before search");

  // Pass 1 (identity): any-age sources describing what the entity IS.
  // Pass 2 (signals): recency-bounded sources for recent developments.
  const [identity, signals] = await Promise.all([
    runWebSearches(
      {
        topic: input.entity,
        focus: input.focus?.trim() || "company project protocol organization profile",
        recencyDays: 0,
      },
      zai,
      deadline,
    ),
    runWebSearches(
      {
        topic: input.entity,
        focus: "news announcement update",
        recencyDays: 365,
      },
      zai,
      deadline,
    ),
  ]);

  const merged = new Map<string, SearchItem>();
  for (const it of [...identity, ...signals]) {
    if (!merged.has(it.url)) merged.set(it.url, it);
  }
  if (merged.size === 0) throw new EntityEngineError("search", "no search results from any query");

  const terms = relevanceTerms(input.entity, input.focus ?? "");
  const selected = selectSources([...merged.values()], MAX_SOURCES, terms);
  if (selected.length < MIN_SOURCES) {
    throw new EntityEngineError("insufficient_sources", `fewer than ${MIN_SOURCES} selectable sources`);
  }

  const read = await readPages(selected, deadline);
  if (read.length < MIN_SOURCES) {
    throw new EntityEngineError("insufficient_sources", `only ${read.length} usable source(s)`);
  }

  // Synthesis (2 attempts, strict JSON, index-cited).
  const sourcesBlock = read
    .map(
      (s, i) =>
        `[${i}] ${s.title}\nURL: ${s.url}\nDATE: ${s.date ?? "unknown"}\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");
  const userPrompt = `ENTITY TO PROFILE: ${input.entity}${
    input.focus ? `\nFocus angle: ${input.focus}` : ""
  }\n\nSOURCES:\n${sourcesBlock}`;

  let profile: ReturnType<typeof validateProfile> | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new EntityEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded facts). Reply with the JSON object ONLY, every fact carrying a valid source_index.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateProfile(raw, read);
    if (!("error" in validated)) {
      profile = validated;
      break;
    }
  }
  if (!profile || "error" in profile) {
    throw new EntityEngineError("synthesize", "could not produce a grounded profile after 2 attempts");
  }

  return {
    ok: true,
    entity: input.entity,
    entity_type: profile.entityType,
    summary: profile.summary,
    aliases: profile.aliases,
    key_facts: profile.keyFacts,
    timeline: profile.timeline,
    recent_signals: profile.recentSignals,
    ambiguity_note: profile.ambiguityNote,
    confidence: profile.confidence,
    sources: read.map(({ text: _text, ...meta }) => meta),
    caveats: profile.caveats,
    generated_at: new Date().toISOString(),
    disclosure:
      "AI-synthesized entity profile from public web sources retrieved at generation time; every key fact, timeline entry, and signal cites its source URL (see sources[]). Sources labeled content_type=snippet are search-result extracts, not full page reads. Ambiguous names are flagged in ambiguity_note rather than merged. This is public-record research, not private-data lookup. Verify critical facts independently.",
  };
}
