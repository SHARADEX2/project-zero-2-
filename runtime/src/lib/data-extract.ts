/**
 * data-extract engine (6th SKU, s352-user-session — owner directive "increase to
 * 10 from 4"). POST /api/x402/data-extract
 *   Body: { "url": http(s) URL (required),
 *           "fields": [{ "name": string 1..60, "description": string <=160 }] 1..6 items (required) }
 *
 * Reads ONE live page and extracts structured data per the buyer's field list.
 * HONESTY CONTRACT: each extracted field carries an evidence quote that is
 * verified VERBATIM server-side; fields without grounded evidence return
 * value null + not_found reason instead of a guess. Priced $0.04 (page read +
 * per-field structured extraction with evidence checks).
 */
import zaiHost from "@/lib/zai";
import { BriefEngineError, withTimeout } from "@/lib/research-brief";
import { fetchPageText, isVerbatimQuote, type PageText } from "@/lib/page-fetch";

export interface ExtractFieldSpec {
  name: string;
  description: string;
}

export interface DataExtractInput {
  url: string;
  fields: ExtractFieldSpec[];
}

export interface ExtractedField {
  name: string;
  value: string | null;
  evidence_quote: string | null;
  confidence: "high" | "medium" | "low" | "none";
  note: string;
}

export interface DataExtractResult {
  ok: true;
  url: string;
  title: string;
  fields: ExtractedField[];
  not_found_count: number;
  generated_at: string;
  disclosure: string;
}

const LLM_TIMEOUT_MS = 60_000;

export class ExtractEngineError extends BriefEngineError {}

const SYSTEM_PROMPT = `You are a data-extraction engine for AI agents. You receive one extracted web page (url, title, text) and a list of requested fields. For EACH field, extract its value from the page text. Output ONLY a JSON object with this exact shape:
{"fields": [{"name": "<the field name exactly as requested>",
  "value": "<the extracted value, <=80 words, grounded ONLY in the page text>" | null,
  "evidence_quote": "VERBATIM substring copied exactly from the page text (8-40 words) that contains the value" | null,
  "confidence": "high" | "medium" | "low" | "none",
  "note": "<=20 words: normalization applied or why not found"}]}
Rules: NEVER guess — if the page does not contain the field's value, set value null, evidence_quote null, confidence "none" and say so in note. evidence_quote must be copied CHARACTER-FOR-CHARACTER from the text (server-verified; unverifiable quotes void the field). One output object per requested field, same order. Output the JSON object only — no markdown fences, no commentary.`;

interface ExtractShape {
  fields?: unknown;
}

function validateExtract(
  raw: string,
  page: PageText,
  requested: ExtractFieldSpec[],
): ExtractedField[] | { error: string } {
  let parsed: ExtractShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as ExtractShape;
  } catch {
    return { error: "not_json" };
  }
  if (!Array.isArray(parsed.fields) || parsed.fields.length < 1) {
    return { error: "missing_fields" };
  }

  const byName = new Map<string, ExtractedField>();
  for (const f of parsed.fields) {
    const obj = f as {
      name?: unknown;
      value?: unknown;
      evidence_quote?: unknown;
      confidence?: unknown;
      note?: unknown;
    };
    const name = typeof obj?.name === "string" ? obj.name.trim().slice(0, 60) : "";
    if (!name) continue;
    let value = typeof obj?.value === "string" ? obj.value.trim().slice(0, 600) : "";
    let quote =
      typeof obj?.evidence_quote === "string" ? obj.evidence_quote.trim().slice(0, 600) : "";
    const confidenceRaw = obj?.confidence;
    let confidence: ExtractedField["confidence"] =
      confidenceRaw === "high" || confidenceRaw === "medium" || confidenceRaw === "low"
        ? confidenceRaw
        : "none";
    const note = typeof obj?.note === "string" ? obj.note.trim().slice(0, 200) : "";

    // Honesty enforcement: a value stands only on a verbatim, findable quote.
    if (value && (!quote || !isVerbatimQuote(quote, page.text))) {
      value = "";
      quote = "";
      confidence = "none";
    }
    byName.set(name, {
      name,
      value: value || null,
      evidence_quote: quote || null,
      confidence: value ? confidence : "none",
      note: value ? note : note || "not found in page text",
    });
  }

  // Preserve requested order; fill any missing requested field as not found.
  const out: ExtractedField[] = requested.map(
    (r) =>
      byName.get(r.name) ?? {
        name: r.name,
        value: null,
        evidence_quote: null,
        confidence: "none" as const,
        note: "not found in page text",
      },
  );
  if (out.every((f) => f.value === null)) return { error: "no_grounded_fields" };
  return out;
}

export async function generateDataExtract(
  input: DataExtractInput,
  deadline: number,
): Promise<DataExtractResult> {
  const page = await fetchPageText(input.url, deadline, 12_000);

  const zai = await zaiHost.create();
  const fieldsBlock = input.fields
    .map((f) => `- ${f.name}${f.description ? `: ${f.description}` : ""}`)
    .join("\n");
  const userPrompt = `URL: ${page.url}\nTITLE: ${page.title || "(none)"}\n\nREQUESTED FIELDS:\n${fieldsBlock}\n\nPAGE TEXT:\n${page.text}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new ExtractEngineError("timeout", "deadline before extract");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded fields). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateExtract(raw, page, input.fields);
    if (!("error" in validated)) {
      return {
        ok: true,
        url: page.url,
        title: page.title,
        fields: validated,
        not_found_count: validated.filter((f) => f.value === null).length,
        generated_at: new Date().toISOString(),
        disclosure:
          "AI structured extraction from one live web page retrieved at generation time; the page's extracted text (truncated to 12,000 chars) is the ONLY input. Every returned value carries an evidence quote verified verbatim server-side — fields without grounded evidence are returned as null (not_found) rather than guessed.",
      };
    }
  }
  throw new ExtractEngineError("synthesize", "could not produce valid extraction after 2 attempts");
}
