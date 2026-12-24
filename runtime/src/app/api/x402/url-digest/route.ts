/**
 * x402-protected API: URL Digest (5th SKU, s352-user-session — owner directive
 * "increase to 10 from 4").
 *
 *   POST /api/x402/url-digest
 *   Content-Type: application/json
 *   Body: { "url": http(s) URL (required; private/loopback hosts refused),
 *           "max_points"?: 3..8 (default 5) }
 *
 * Reads ONE live page and returns a structured digest: page type, summary,
 * key points, entities, verbatim quotes (server-verified). Priced $0.02 —
 * one page read + one synthesis pass. Settlement happens ONLY after this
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
import { DigestEngineError, generateUrlDigest } from "@/lib/url-digest";
import { safeHttpUrl } from "@/lib/page-fetch";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const URLDIGEST_PRICE = process.env.X402_URLDIGEST_PRICE ?? "$0.02";
const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/url-digest`;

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
  const perMin = slidingWindow(`ud:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`ud:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("ud:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const result = await generateUrlDigest({ url: parsedUrl.toString(), maxPoints }, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof DigestEngineError || e instanceof Error) {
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

const udDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    url: "https://www.x402.org/",
    max_points: 5,
  },
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", format: "uri" },
      max_points: { type: "integer", minimum: 3, maximum: 8, default: 5 },
    },
    required: ["url"],
  },
  output: {
    example: {
      ok: true,
      url: "https://www.x402.org/",
      title: "x402",
      published_time: null,
      page_type: "landing_page",
      summary: "…<=80-word summary of what the page is and says…",
      key_points: [{ point: "…concrete fact from the page…" }],
      entities: ["x402", "Coinbase"],
      quotes: [{ quote: "…verbatim quote copied from the page text…", context: "…" }],
      confidence: "medium",
      generated_at: "2026-11-10T00:00:00.000Z",
      disclosure: "AI digest of one live web page; quotes verified verbatim server-side.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = withX402(
  handler,
  {
    "/api/x402/url-digest": {
      accepts: x402Accepts(URLDIGEST_PRICE),
      resource: RESOURCE_URL,
      serviceName: "URL Digest API",
      tags: ["url", "digest", "summarize", "page-reader", "extraction", "citations"],
      description:
        "Use this when your agent needs to understand ONE page fast: fetches the live URL and returns a structured digest — page type, summary, 3-8 key points, entities, and verbatim quotes (server-verified against the page text, so quotes are never invented). No API key, no signup — x402 per-call payment only. For claim verification use Fact Check; for field-level structured data use Data Extract on the same origin.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "url-digest",
          price: URLDIGEST_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {url (public http(s) URL), max_points? (3-8, default 5)}.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(udDiscovery),
    },
  },
  resourceServer,
);
