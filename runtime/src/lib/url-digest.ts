/**
 * url-digest engine (5th SKU, s352-user-session — owner directive "increase to 10
 * from 4"). POST /api/x402/url-digest
 *   Body: { "url": http(s) URL (required),
 *           "max_points"?: 3..8 (default 5) }
 *
 * Reads ONE live page and produces a structured digest: page type, summary,
 * key points, entities, and verbatim quotes. HONESTY CONTRACT: every quote is
 * verified VERBATIM against the extracted page text server-side — a quote that
 * cannot be found in the page is dropped (never shown). Priced $0.02 (one page
 * read + one synthesis pass).
 */
import zaiHost from "@/lib/zai";
import { BriefEngineError, withTimeout } from "@/lib/research-brief";
import { fetchPageText, isVerbatimQuote, type PageText } from "@/lib/page-fetch";

export interface UrlDigestInput {
  url: string;
  maxPoints: number;
}

export interface DigestPoint {
  point: string;
}

export interface DigestQuote {
  quote: string;
  context: string;
}

export interface UrlDigestResult {
  ok: true;
  url: string;
  title: string;
  published_time: string | null;
  page_type: string;
  summary: string;
  key_points: DigestPoint[];
  entities: string[];
  quotes: DigestQuote[];
  confidence: "high" | "medium" | "low";
  generated_at: string;
  disclosure: string;
}

const LLM_TIMEOUT_MS = 60_000;

export class DigestEngineError extends BriefEngineError {}

const PAGE_TYPES = new Set([
  "article",
  "documentation",
  "product_page",
  "news",
  "blog_post",
  "landing_page",
  "research_report",
  "forum_thread",
  "reference",
  "other",
]);

const SYSTEM_PROMPT = `You are a page-digest engine for AI agents. You receive one extracted web page (url, title, date, text) and produce a structured digest. Output ONLY a JSON object with this exact shape:
{"page_type": "article" | "documentation" | "product_page" | "news" | "blog_post" | "landing_page" | "research_report" | "forum_thread" | "reference" | "other",
 "summary": "<=80 words: what this page is and what it says",
 "key_points": [{"point": "<=30 words, one concrete fact FROM THE PAGE"}],
 "entities": ["named entities that appear in the page (people, orgs, products, places) — max 10"],
 "quotes": [{"quote": "VERBATIM substring copied exactly from the page text (8-40 words)", "context": "<=15 words: where it sits / why it matters"}],
 "confidence": "high" | "medium" | "low"}
Rules: derive everything ONLY from the page text — never from your own knowledge. key_points: 3..max_points items. quotes: 1-3 items, each copied CHARACTER-FOR-CHARACTER from the text (you will be dropped if the text does not contain you). If the page is too thin to summarize, set confidence "low" and say so in the summary. Output the JSON object only — no markdown fences, no commentary.`;

interface DigestShape {
  page_type?: unknown;
  summary?: unknown;
  key_points?: unknown;
  entities?: unknown;
  quotes?: unknown;
  confidence?: unknown;
}

function validateDigest(
  raw: string,
  page: PageText,
  maxPoints: number,
):
  | {
      page_type: string;
      summary: string;
      key_points: DigestPoint[];
      entities: string[];
      quotes: DigestQuote[];
      confidence: "high" | "medium" | "low";
    }
  | { error: string } {
  let parsed: DigestShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as DigestShape;
  } catch {
    return { error: "not_json" };
  }

  const pageType =
    typeof parsed.page_type === "string" && PAGE_TYPES.has(parsed.page_type)
      ? parsed.page_type
      : "other";
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 900) : "";
  if (!summary) return { error: "missing_summary" };

  const confidence =
    parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";

  if (!Array.isArray(parsed.key_points) || parsed.key_points.length < 3) {
    return { error: "missing_points" };
  }
  const points: DigestPoint[] = [];
  for (const p of parsed.key_points.slice(0, maxPoints)) {
    const point = typeof (p as { point?: unknown })?.point === "string"
      ? ((p as { point: string }).point.trim().slice(0, 400))
      : "";
    if (point) points.push({ point });
  }
  if (points.length < 3) return { error: "points_failed_validation" };

  const entities: string[] = Array.isArray(parsed.entities)
    ? parsed.entities
        .filter((e): e is string => typeof e === "string" && e.trim().length > 1)
        .map((e) => e.trim().slice(0, 120))
        .slice(0, 10)
    : [];

  // Verbatim enforcement: keep only quotes the page actually contains.
  const quotes: DigestQuote[] = [];
  if (Array.isArray(parsed.quotes)) {
    for (const q of parsed.quotes.slice(0, 3)) {
      const obj = q as { quote?: unknown; context?: unknown };
      const quote = typeof obj?.quote === "string" ? obj.quote.trim().slice(0, 600) : "";
      const context =
        typeof obj?.context === "string" ? obj.context.trim().slice(0, 200) : "";
      if (quote && isVerbatimQuote(quote, page.text)) {
        quotes.push({ quote, context });
      }
    }
  }

  return { page_type: pageType, summary, key_points: points, entities, quotes, confidence };
}

export async function generateUrlDigest(
  input: UrlDigestInput,
  deadline: number,
): Promise<UrlDigestResult> {
  const page = await fetchPageText(input.url, deadline, 12_000);

  const zai = await zaiHost.create();
  const userPrompt = `URL: ${page.url}\nTITLE: ${page.title || "(none)"}\nDATE: ${
    page.publishedTime ?? "unknown"
  }\nMAX_POINTS: ${input.maxPoints}\n\nPAGE TEXT:\n${page.text}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new DigestEngineError("timeout", "deadline before digest");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded content). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateDigest(raw, page, input.maxPoints);
    if (!("error" in validated)) {
      return {
        ok: true,
        url: page.url,
        title: page.title,
        published_time: page.publishedTime,
        page_type: validated.page_type,
        summary: validated.summary,
        key_points: validated.key_points,
        entities: validated.entities,
        quotes: validated.quotes,
        confidence: validated.confidence,
        generated_at: new Date().toISOString(),
        disclosure:
          "AI digest of one live web page retrieved at generation time; the page's extracted text (truncated to 12,000 chars) is the ONLY input. Every quote was verified verbatim against that text server-side — quotes that could not be found were dropped. Not affiliated with the page's publisher.",
      };
    }
  }
  throw new DigestEngineError("synthesize", "could not produce valid digest JSON after 2 attempts");
}
