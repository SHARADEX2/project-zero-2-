/**
 * x402-protected API: Code Review (7th SKU, x402-growth s352 — owner directive
 * "increase to 10 from 4" + "upgrade the new SKUs to perform better").
 *
 *   POST /api/x402/code-review
 *   Content-Type: application/json
 *   Body: { "language": string 2..30 chars (required),
 *           "code": string 10..8000 chars (required),
 *           "focus"?: "all"|"security"|"bugs"|"performance" (default "all") }
 *
 * Pure-LLM senior review of a code snippet — no web step, so it is fast.
 * Returns severity/category-tagged findings with line hints and actionable
 * suggestions, plus an overall assessment and risk level. Zero findings is a
 * valid (honest) answer for clean code. Priced $0.02. Settlement happens ONLY
 * after this handler returns <400.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_CODEREVIEW_PRICE,
  resourceServer,
  x402Accepts,
} from "@/lib/x402-server";
import {
  BriefEngineError,
  generateCodeReview,
  type CodeReviewInput,
} from "@/lib/agent-jobs";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/code-review`;
const TOTAL_BUDGET_MS = 55_000; /* s431: capped from 60_000 — Vercel Hobby 60s function ceiling */
const MAX_BODY_BYTES = 16_384;
const FOCUSES = new Set(["all", "security", "bugs", "performance"]);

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

  const language = typeof body.language === "string" ? body.language.trim() : "";
  if (language.length < 2 || language.length > 30) {
    return jsonError(400, { error: "invalid_language", detail: "language must be 2..30 characters" });
  }
  const code = typeof body.code === "string" ? body.code : "";
  if (code.length < 10 || code.length > 8000) {
    return jsonError(400, { error: "invalid_code", detail: "code must be 10..8000 characters" });
  }
  let focus: CodeReviewInput["focus"] = "all";
  if (body.focus !== undefined) {
    if (typeof body.focus !== "string" || !FOCUSES.has(body.focus)) {
      return jsonError(400, { error: "invalid_focus", detail: "one of all, security, bugs, performance" });
    }
    focus = body.focus as CodeReviewInput["focus"];
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`cr:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`cr:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("cr:global", 90, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const input: CodeReviewInput = { language, code, focus };
  try {
    const result = await generateCodeReview(input, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof BriefEngineError || e instanceof Error) {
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

const crDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    language: "typescript",
    code: "function sum(a, b) { return a + b; }",
    focus: "all",
  },
  inputSchema: {
    type: "object",
    properties: {
      language: { type: "string", minLength: 2, maxLength: 30 },
      code: { type: "string", minLength: 10, maxLength: 8000 },
      focus: { type: "string", enum: ["all", "security", "bugs", "performance"] },
    },
    required: ["language", "code"],
  },
  output: {
    example: {
      ok: true,
      language: "typescript",
      focus: "all",
      findings: [
        {
          severity: "medium",
          category: "bug",
          line_hint: "function sum",
          issue: "Inputs are not validated; non-numeric arguments produce NaN.",
          suggestion: "Coerce or validate inputs before adding.",
        },
      ],
      overall_assessment: "Small utility; low risk...",
      risk_level: "low",
      generated_at: "2026-11-14T00:00:00.000Z",
      disclosure: "AI static review of the submitted snippet only...",
      catalog_url: "https://example-origin/llms.txt",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "code-review",
  withX402(
  handler,
  {
    "/api/x402/code-review": {
      accepts: x402Accepts(X402_CODEREVIEW_PRICE),
      resource: RESOURCE_URL,
      serviceName: "Code review with cited rationale and risk notes — paste code, get a senior-style review",
      tags: ["code-review", "static-analysis", "security", "bugs", "developer", "review", "lint"],
      description:
        "Use this when your agent writes or receives code and needs a second pass before shipping: severity-tagged findings (security/bug/performance/style/maintainability) with line hints and concrete fix suggestions, plus an overall risk level. No web step — fast. Clean code honestly returns zero findings. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "code-review",
          price: X402_CODEREVIEW_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {language (2-30 chars), code (10-8000 chars), focus? (all|security|bugs|performance)}.",
        },
      }),
      extensions: declareDiscoveryExtension(crDiscovery),
    },
  },
  resourceServer,
  ),
);
