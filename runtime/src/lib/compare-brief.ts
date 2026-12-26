/**
 * compare-brief engine (10th SKU, s352-user-session — owner directive "increase
 * to 10 from 4"). POST /api/x402/compare-brief
 *   Body: { "subjects": [string 3..80] x 2..4 (required),
 *           "aspects"?: [string <=40] x 1..4 (optional lenses),
 *           "max_sources_per_subject"?: 2..3 (default 2) }
 *
 * Head-to-head comparison: per-subject live web search → 2-3 sources each →
 * cross-subject comparison matrix with per-cell citations + key differences.
 * HONESTY CONTRACT: every matrix cell cites its source; "insufficient_data"
 * cells are first-class when a subject's sources are thin. Priced $0.05
 * (multi-subject searches + page reads, flagship-tier).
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

export interface CompareBriefInput {
  subjects: string[];
  aspects: string[];
  maxSourcesPerSubject: number;
}

export interface MatrixCell {
  subject: string;
  value: string;
  source_url: string;
  source_title: string;
}

export interface MatrixRow {
  aspect: string;
  cells: MatrixCell[];
}

export interface KeyDifference {
  difference: string;
  source_url: string;
  source_title: string;
}

export interface CompareBriefResult {
  ok: true;
  subjects: string[];
  aspects: string[];
  matrix: MatrixRow[];
  key_differences: KeyDifference[];
  sources: Array<{ url: string; title: string; date: string | null; retrieved_at: string }>;
  confidence: "high" | "medium" | "low";
  caveats: string;
  generated_at: string;
  disclosure: string;
}

const LLM_TIMEOUT_MS = 90_000;

export class CompareEngineError extends BriefEngineError {}

const SYSTEM_PROMPT = `You are a comparison-brief engine for AI agents. You receive 2-4 subject names, optional aspect lenses, and numbered web sources (title, url, date, content_type, extracted text) where each source's SUBJECT is labeled. Produce a head-to-head comparison. Output ONLY a JSON object with this exact shape:
{"aspects": ["the comparison aspects you actually used — 3-5 short labels (<=40 chars each)"],
 "matrix": [{"aspect": "<aspect label>", "cells": [{"subject": "<subject name exactly as given>", "value": "<=30 words grounded in the sources", "source_index": <0-based index into the numbered sources>}]}],
 "key_differences": [{"difference": "<=30 words: the single most decision-relevant difference", "source_index": <0-based index>}],
 "confidence": "high" | "medium" | "low",
 "caveats": "<=50 words: thin/missing sides, stale data"}
Rules: every cell value MUST come from the cited source text — never your own knowledge. If sources do not cover a subject for an aspect, use value "insufficient_data in retrieved sources" and still cite the closest source. One cell per subject per aspect (cells for ALL subjects). matrix rows: 3-5. key_differences: 1-3. Output the JSON object only — no markdown fences, no commentary.`;

interface CompareShape {
  aspects?: unknown;
  matrix?: unknown;
  key_differences?: unknown;
  confidence?: unknown;
  caveats?: unknown;
}

interface CellShape {
  subject?: unknown;
  value?: unknown;
  source_index?: unknown;
}

async function synthesize(
  input: CompareBriefInput,
  sources: Array<{
    text: string;
    url: string;
    title: string;
 date: string | null;
    content_type: "page" | "snippet";
    subjectLabel?: string;
  }>,
  deadline: number,
): Promise<
  Omit<CompareBriefResult, "ok" | "subjects" | "sources" | "generated_at" | "disclosure">
> {
  const zai = await zaiHost.create();
  const sourcesBlock = sources
    .map(
      (s, i) =>
        `[${i}] SUBJECT: ${s.subjectLabel ?? ""}\n${s.title}\nURL: ${s.url}\nDATE: ${
          s.date ?? "unknown"
        }\nCONTENT_TYPE: ${s.content_type}\nTEXT: ${s.text}`,
    )
    .join("\n\n---\n\n");
  const aspectsLine = input.aspects.length
    ? `PREFERRED ASPECT LENSES (use if covered, else choose your own): ${input.aspects.join("; ")}`
    : "Choose 3-5 decision-relevant comparison aspects yourself.";
  const userPrompt = `SUBJECTS: ${input.subjects.join(" | ")}\n${aspectsLine}\n\nSOURCES:\n${sourcesBlock}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new CompareEngineError("timeout", "deadline before synthesis");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded cells). Reply with the JSON object ONLY.`,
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
    let parsed: CompareShape;
    try {
      parsed = JSON.parse(trimmed) as CompareShape;
    } catch {
      continue;
    }

    const aspects = Array.isArray(parsed.aspects)
      ? parsed.aspects
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim().slice(0, 40))
          .slice(0, 5)
      : [];
    if (aspects.length < 3) continue;
    const confidence =
      parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";
    const caveats =
      typeof parsed.caveats === "string" ? parsed.caveats.trim().slice(0, 500) : "";

    const meta = sources.map(({ url, title, date }) => ({ url, title, date }));
    const cite = (idx: unknown): { url: string; title: string } | null => {
      if (typeof idx !== "number") return null;
      const i = Math.floor(idx);
      if (i < 0 || i >= meta.length) return null;
      return meta[i];
    };

    const matrix: MatrixRow[] = [];
    if (Array.isArray(parsed.matrix)) {
      for (const row of parsed.matrix.slice(0, 5)) {
        const r = row as { aspect?: unknown; cells?: unknown };
        const aspect = typeof r?.aspect === "string" ? r.aspect.trim().slice(0, 40) : "";
        if (!aspect || !Array.isArray(r?.cells)) continue;
        const cells: MatrixCell[] = [];
        for (const c of (r.cells as CellShape[]).slice(0, input.subjects.length)) {
          const subject = typeof c?.subject === "string" ? c.subject.trim().slice(0, 80) : "";
          const value = typeof c?.value === "string" ? c.value.trim().slice(0, 400) : "";
          const src = cite(c?.source_index);
          const known = input.subjects.find((s) => s.toLowerCase() === subject.toLowerCase());
          if (!known || !value || !src) continue;
          cells.push({ subject: known, value, source_url: src.url, source_title: src.title });
        }
        if (cells.length === input.subjects.length) matrix.push({ aspect, cells });
      }
    }
    if (matrix.length < 3) continue;

    const diffs: KeyDifference[] = [];
    if (Array.isArray(parsed.key_differences)) {
      for (const d of parsed.key_differences.slice(0, 3)) {
        const obj = d as { difference?: unknown; source_index?: unknown };
        const difference =
          typeof obj?.difference === "string" ? obj.difference.trim().slice(0, 400) : "";
        const src = cite(obj?.source_index);
        if (difference && src) diffs.push({ difference, source_url: src.url, source_title: src.title });
      }
    }
    if (diffs.length < 1) continue;

    return { aspects, matrix, key_differences: diffs, confidence, caveats };
  }
  throw new CompareEngineError("synthesize", "could not produce valid comparison after 2 attempts");
}

export async function generateCompareBrief(
  input: CompareBriefInput,
  deadline: number,
): Promise<CompareBriefResult> {
  const zai: ZaiClient = await zaiHost.create();

  // Per-subject search; tag every source with its subject for the prompt.
  const tagged: Array<SearchItem & { subjectLabel: string }> = [];
  for (const subject of input.subjects) {
    if (Date.now() > deadline) throw new CompareEngineError("timeout", "deadline before search");
    const results = await runWebSearches(
      { topic: subject, focus: "comparison overview specs", recencyDays: 0 },
      zai,
      deadline,
    );
    const terms = relevanceTerms(subject, "comparison overview");
    const selected = selectSources(results, input.maxSourcesPerSubject, terms);
    for (const s of selected) tagged.push({ ...s, subjectLabel: subject });
  }
  if (tagged.length < input.subjects.length) {
    throw new CompareEngineError("insufficient_sources", "not enough sources across subjects");
  }

  const read = await readPages(tagged, deadline);
  // Map by URL (readPages drops failed reads, so index order is not guaranteed).
  const labelBy = new Map(tagged.map((t) => [t.url, t.subjectLabel]));
  const labeled = read.map((r) => ({ ...r, subjectLabel: labelBy.get(r.url) ?? "" }));

  const result = await synthesize(input, labeled, deadline);

  return {
    ok: true,
    subjects: input.subjects,
    ...result,
    sources: labeled.map(({ text: _text, subjectLabel: _s, ...meta }) => meta),
    generated_at: new Date().toISOString(),
    disclosure:
      "AI comparison synthesized ONLY from live web sources retrieved at generation time; every matrix cell and key difference cites its source URL. 'insufficient_data' cells mean the retrieved sources did not cover that side — the engine does not guess from prior knowledge.",
  };
}
