/**
 * x402-protected API: URL Summary (5th SKU, x402-growth s352 — owner directive
 * "increase to 10 from 4" + "upgrade the new SKUs to perform better").
 *
 *   POST /api/x402/url-summary
 *   Content-Type: application/json
 *   Body: { "url": string (http/https, required),
 *           "detail"?: "brief"|"standard"|"detailed" (default "standard"),
 *           "max_points"?: 3-8 (default 5) }
 *
 * Distills ONE buyer-provided URL into a summary + section-hinted key points.
 * The buyer already knows the exact page — no search step, so it is fast and
 * cheap. Priced $0.01 (same as quick-brief; that one searches, this one reads
 * the page you already have). Settlement happens ONLY after this handler
 * returns <400 — unreadable pages are never charged.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_URLSUM_PRICE,
  resourceServer,
  x402Accepts,
} from "@/lib/x402-server";
import {
  BriefEngineError,
  generateUrlSummary,
  type UrlSummaryInput,
} from "@/lib/agent-jobs";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/url-summary`;
const TOTAL_BUDGET_MS = 45_000;
const MAX_BODY_BYTES = 2_048;
const DETAILS = new Set(["brief", "standard", "detailed"]);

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

  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!/^https?:\/\/\S{4,2048}$/i.test(url)) {
    return jsonError(400, { error: "invalid_url", detail: "url must be an http(s) URL string" });
  }
  let detail: UrlSummaryInput["detail"] = "standard";
  if (body.detail !== undefined) {
    if (typeof body.detail !== "string" || !DETAILS.has(body.detail)) {
      return jsonError(400, { error: "invalid_detail", detail: "one of brief, standard, detailed" });
    }
    detail = body.detail as UrlSummaryInput["detail"];
  }
  let maxPoints = 5;
  if (body.max_points !== undefined) {
    if (
      typeof body.max_points !== "number" ||
      !Number.isInteger(body.max_points) ||
      body.max_points < 3 ||
      body.max_points > 8
    ) {
      return jsonError(400, { error: "invalid_max_points", detail: "integer 3..8" });
    }
    maxPoints = body.max_points;
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`us:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`us:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("us:global", 90, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const input: UrlSummaryInput = { url, detail, maxPoints };
  try {
    const result = await generateUrlSummary(input, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof BriefEngineError || e instanceof Error) {
      const stage = (e as { stage?: string }).stage;
      if (stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      if (stage === "read") {
        return jsonError(502, { error: "page_unreadable", detail: "the URL could not be read or was too thin — you were not charged" });
      }
      return jsonError(502, { error: "upstream_failed", stage: stage ?? "unknown" });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const usDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    url: "https://example.com/long-article",
    detail: "standard",
    max_points: 5,
  },
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", pattern: "^https?://" },
      detail: { type: "string", enum: ["brief", "standard", "detailed"] },
      max_points: { type: "integer", minimum: 3, maximum: 8 },
    },
    required: ["url"],
  },
  output: {
    example: {
      ok: true,
      url: "https://example.com/long-article",
      title: "Example article",
      detail: "standard",
      summary: "...<=120 words: what this page is and says...",
      key_points: [{ point: "...concrete fact from the page...", section_hint: "pricing section" }],
      source_word_count: 2400,
      source_published: "2026-11-01",
      generated_at: "2026-11-14T00:00:00.000Z",
      disclosure: "AI summary of the single page...",
      catalog_url: "https://example-origin/llms.txt",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = withX402(
  handler,
  {
    "/api/x402/url-summary": {
      accepts: x402Accepts(X402_URLSUM_PRICE),
      resource: RESOURCE_URL,
      serviceName: "URL Summary API",
      tags: ["summarize", "url", "page-reader", "digest", "reading"],
      description:
        "Use this when your agent already has the exact URL and needs it distilled: reads that ONE page live and returns a summary plus 3-8 key points, each tagged with the page section it came from. Detail levels: brief / standard / detailed. No API key, no signup — x402 per-call payment only. For discovering sources yourself use quick-brief ($0.01); for depth across multiple sources use research-brief ($0.05).",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "url-summary",
          price: X402_URLSUM_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {url (http/https), detail? (brief|standard|detailed), max_points? (3-8)}.",
        },
      }),
      extensions: declareDiscoveryExtension(usDiscovery),
    },
  },
  resourceServer,
);
