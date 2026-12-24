/**
 * x402-protected API: QA Answer (7th SKU, s352-user-session — owner directive
 * "increase to 10 from 4").
 *
 *   POST /api/x402/qa-answer
 *   Content-Type: application/json
 *   Body: { "url": http(s) URL (required; private/loopback hosts refused),
 *           "question": string 10..300 chars (required) }
 *
 * Reads ONE live page and answers a question grounded ONLY in that page.
 * found_in_page=false is a first-class outcome; citations are verbatim quotes
 * verified server-side. Priced $0.02. Settlement happens ONLY after this
 * handler returns <400; invalid input, rate limits, upstream failures and
 * timeouts are never charged.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import { QaEngineError, generateQaAnswer } from "@/lib/qa-answer";
import { safeHttpUrl } from "@/lib/page-fetch";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const QA_PRICE = process.env.X402_QA_PRICE ?? "$0.02";
const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/qa-answer`;

const TOTAL_BUDGET_MS = 45_000;
const MAX_BODY_BYTES = 2_048;

interface JsonError {
  error: string;
  [k: string]: unknown;
}

function jsonError(status: number, body: JsonError, retryAfter?: number): NextResponse {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
  return NextResponse.json(body, { status, headers });
}

async function handler(request: NextRequest): Promise<NextResponse> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return jsonError(413, { error: "body_too_large", max_bytes: MAX_BODY_BYTES });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return jsonError(413, { error: "body_too_large", max_bytes: MAX_BODY_BYTES });
    }
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonError(400, { error: "invalid_json" });
  }

  const urlRaw = typeof body.url === "string" ? body.url.trim() : "";
  const parsedUrl = safeHttpUrl(urlRaw);
  if (!parsedUrl) {
    return jsonError(400, {
      error: "invalid_url",
      detail: "url must be a public http(s) URL (private/loopback hosts refused)",
    });
  }
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (question.length < 10 || question.length > 300) {
    return jsonError(400, {
      error: "invalid_question",
      detail: "question must be a string of 10..300 characters",
    });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`qa:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`qa:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("qa:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const result = await generateQaAnswer({ url: parsedUrl.toString(), question }, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof QaEngineError || e instanceof Error) {
      const stage = (e as { stage?: string }).stage;
      if (stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      return jsonError(502, { error: "upstream_failed", stage: stage ?? "unknown" });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const qaDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    url: "https://www.x402.org/",
    question: "Which payment scheme does the x402 protocol use?",
  },
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", format: "uri" },
      question: { type: "string", minLength: 10, maxLength: 300 },
    },
    required: ["url", "question"],
  },
  output: {
    example: {
      ok: true,
      url: "https://www.x402.org/",
      question: "Which payment scheme does the x402 protocol use?",
      found_in_page: true,
      answer: "…<=100-word answer grounded in the page…",
      citations: [{ quote: "…verbatim quote from the page…", relevance: "states the scheme" }],
      confidence: "high",
      generated_at: "2026-11-10T00:00:00.000Z",
      disclosure: "AI answer grounded only in the provided page; citations verified verbatim.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = withX402(
  handler,
  {
    "/api/x402/qa-answer": {
      accepts: x402Accepts(QA_PRICE),
      resource: RESOURCE_URL,
      serviceName: "QA Answer API",
      tags: ["question-answering", "url", "page-reader", "citations", "grounded"],
      description:
        "Use this when your agent has ONE page and ONE question: reads the live URL and answers grounded ONLY in that page — with verbatim citations (server-verified), or an honest found_in_page=false when the page does not answer. No API key, no signup — x402 per-call payment only. For open-web research use Research Brief on the same origin.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "qa-answer",
          price: QA_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {url (public http(s) URL), question (10-300 chars)}.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(qaDiscovery),
    },
  },
  resourceServer,
);
