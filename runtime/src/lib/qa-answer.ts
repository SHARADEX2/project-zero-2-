/**
 * qa-answer engine (7th SKU, s352-user-session — owner directive "increase to
 * 10 from 4"). POST /api/x402/qa-answer
 *   Body: { "url": http(s) URL (required),
 *           "question": string 10..300 chars (required) }
 *
 * Reads ONE live page and answers a question GROUNDED in that page only.
 * HONESTY CONTRACT: citations are verbatim quotes verified server-side;
 * found_in_page=false is a first-class outcome when the page does not answer
 * the question — the engine never guesses beyond the page. Priced $0.02.
 */
import zaiHost from "@/lib/zai";
import { BriefEngineError, withTimeout } from "@/lib/research-brief";
import { fetchPageText, isVerbatimQuote, type PageText } from "@/lib/page-fetch";

export interface QaAnswerInput {
  url: string;
  question: string;
}

export interface QaCitation {
  quote: string;
  relevance: string;
}

export interface QaAnswerResult {
  ok: true;
  url: string;
  question: string;
  found_in_page: boolean;
  answer: string;
  citations: QaCitation[];
  confidence: "high" | "medium" | "low";
  generated_at: string;
  disclosure: string;
}

const LLM_TIMEOUT_MS = 60_000;

export class QaEngineError extends BriefEngineError {}

const SYSTEM_PROMPT = `You are a question-answering engine for AI agents. You receive one extracted web page (url, title, text) and a question. Answer the question USING ONLY that page. Output ONLY a JSON object with this exact shape:
{"found_in_page": true | false,
 "answer": "<=100 words answering the question from the page" | "<=40 words explaining what the page covers instead",
 "citations": [{"quote": "VERBATIM substring copied exactly from the page text (8-40 words) that supports the answer", "relevance": "<=15 words"}],
 "confidence": "high" | "medium" | "low"}
Rules: found_in_page=false when the page does not contain the answer — then answer describes what the page DOES cover, citations may quote the closest relevant passage, confidence is "low". NEVER use your own knowledge to fill gaps. citations: 1-3 items when found, 0-1 otherwise; quotes must be copied CHARACTER-FOR-CHARACTER (server-verified). Output the JSON object only — no markdown fences, no commentary.`;

interface QaShape {
  found_in_page?: unknown;
  answer?: unknown;
  citations?: unknown;
  confidence?: unknown;
}

function validateQa(
  raw: string,
  page: PageText,
):
  | {
      found: boolean;
      answer: string;
      citations: QaCitation[];
      confidence: "high" | "medium" | "low";
    }
  | { error: string } {
  let parsed: QaShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as QaShape;
  } catch {
    return { error: "not_json" };
  }

  const found = parsed.found_in_page === true;
  const answer = typeof parsed.answer === "string" ? parsed.answer.trim().slice(0, 1200) : "";
  if (!answer) return { error: "missing_answer" };
  const confidence =
    parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";

  const citations: QaCitation[] = [];
  if (Array.isArray(parsed.citations)) {
    for (const c of parsed.citations.slice(0, 3)) {
      const obj = c as { quote?: unknown; relevance?: unknown };
      const quote = typeof obj?.quote === "string" ? obj.quote.trim().slice(0, 600) : "";
      const relevance =
        typeof obj?.relevance === "string" ? obj.relevance.trim().slice(0, 200) : "";
      if (quote && isVerbatimQuote(quote, page.text)) {
        citations.push({ quote, relevance });
      }
    }
  }
  // A found answer must stand on >=1 verbatim citation; otherwise downgrade.
  if (found && citations.length === 0) return { error: "ungrounded_answer" };

  return { found, answer, citations, confidence };
}

export async function generateQaAnswer(
  input: QaAnswerInput,
  deadline: number,
): Promise<QaAnswerResult> {
  const page = await fetchPageText(input.url, deadline, 12_000);

  const zai = await zaiHost.create();
  const userPrompt = `URL: ${page.url}\nTITLE: ${page.title || "(none)"}\n\nQUESTION: ${input.question}\n\nPAGE TEXT:\n${page.text}`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new QaEngineError("timeout", "deadline before answer");
    const completion = (await withTimeout(
      zai.chat.completions.create({
        messages: [
          { role: "assistant", content: SYSTEM_PROMPT },
          {
            role: "user",
            content:
              attempt === 1
                ? userPrompt
                : `${userPrompt}\n\nIMPORTANT: your previous reply was rejected (invalid JSON or ungrounded answer). Reply with the JSON object ONLY.`,
          },
        ],
        thinking: { type: "disabled" },
      }) as never,
      LLM_TIMEOUT_MS,
      "llm",
    )) as unknown as { choices?: { message?: { content?: string } }[] };
    const raw = completion?.choices?.[0]?.message?.content ?? "";
    if (!raw) continue;
    const validated = validateQa(raw, page);
    if (!("error" in validated)) {
      return {
        ok: true,
        url: page.url,
        question: input.question,
        found_in_page: validated.found,
        answer: validated.answer,
        citations: validated.citations,
        confidence: validated.confidence,
        generated_at: new Date().toISOString(),
        disclosure:
          "AI answer grounded ONLY in one live web page retrieved at generation time (text truncated to 12,000 chars). Citations are verbatim quotes verified server-side. found_in_page=false means the page does not answer the question — the engine does not guess beyond the page.",
      };
    }
  }
  throw new QaEngineError("synthesize", "could not produce valid answer after 2 attempts");
}
