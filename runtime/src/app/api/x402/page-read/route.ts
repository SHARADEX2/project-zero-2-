/**
 * x402-protected API: Page Read (13th SKU, s367-us — owner directive "build
 * every potential SKUs right now with top quality").
 *
 *   POST /api/x402/page-read
 *   Content-Type: application/json
 *   Body: { "url": public http(s) URL (required),
 *           "max_chars": 1000..24000 (optional, default 12000) }
 *
 * RAW page text extraction at $0.01 — the scraping half of the market's #1
 * demand lane (search + scrape = 42-48% of all paid x402 calls; s366
 * analysis). The buyer gets the live page's own text (scripts/markup
 * stripped) in its size budget, without running a browser. For digests,
 * Q&A, or field extraction over a page, use url-digest / qa-answer /
 * data-extract instead — this SKU is the raw primitive.
 *
 * Honesty contract: the response reports the exact char count and whether it
 * truncated at the caller's max_chars. Pages with <200 extractable chars
 * return 502 (never charged) — charging for an empty page would be
 * dishonest. Private/loopback/forbidden hosts refused (SSRF guard).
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
import { PageReadEngineError, generatePageRead } from "@/lib/page-read";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Mirrors X402_PAGEREAD_PRICE in src/lib/x402-server.ts (same env name). */
const PAGEREAD_PRICE = process.env.X402_PAGEREAD_PRICE ?? "$0.01";
const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/page-read`;

/** Wall-clock budget (ms). 504 on overrun — buyer not charged. */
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
  /* -------- 1. body size + parse -------- */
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

  /* -------- 2. strict input validation -------- */
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!/^https?:\/\/.+\..+/i.test(url) || url.length > 2048) {
    return jsonError(400, {
      error: "invalid_url",
      detail: "url must be a public http(s) URL",
    });
  }
  let maxChars = 12_000;
  if (body.max_chars !== undefined) {
    if (
      typeof body.max_chars !== "number" ||
      !Number.isInteger(body.max_chars) ||
      body.max_chars < 1000 ||
      body.max_chars > 24000
    ) {
      return jsonError(400, { error: "invalid_max_chars", detail: "integer 1000..24000" });
    }
    maxChars = body.max_chars;
  }

  /* -------- 3. rate limiting (light SKU: one page fetch, no LLM) -------- */
  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`pr:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`pr:iph:${ip}`, 40, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("pr:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(3)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 10 }, 10);
  }

  /* -------- 4. read (bounded by deadline) -------- */
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const result = await generatePageRead({ url, maxChars }, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof PageReadEngineError) {
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      if (e.stage === "invalid_url" || e.stage === "forbidden_host") {
        return jsonError(400, { error: e.stage, detail: e.message });
      }
      if (e.stage === "read") {
        return jsonError(502, {
          error: "upstream_failed",
          detail:
            "the page could not be read (unreachable, blocked, or fewer than 200 extractable characters) — not charged",
        });
      }
      return jsonError(502, { error: "upstream_failed", stage: e.stage });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

/** Bazaar discovery config (method passed via const + cast, as across the catalog). */
const prDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { url: "https://www.x402.org/", max_chars: 6000 },
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", format: "uri", maxLength: 2048 },
      max_chars: { type: "integer", minimum: 1000, maximum: 24000 },
    },
    required: ["url"],
  },
  output: {
    example: {
      ok: true,
      url: "https://www.x402.org/",
      title: "x402 — the internet-native payment protocol",
      published_time: null,
      text: "…the page's own text, markup stripped…",
      chars: 6000,
      truncated: true,
      generated_at: "2026-11-22T00:00:00.000Z",
      disclosure: "Text extracted from the live page at call time…",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "page-read",
  withX402(
  handler,
  {
    "/api/x402/page-read": {
      accepts: x402Accepts(PAGEREAD_PRICE),
      resource: RESOURCE_URL,
      serviceName: "RAW page text extraction — read any URL to your character budget, $0.01 per call",
      tags: ["scraping", "web-read", "page-read", "text-extraction", "raw", "url-to-text", "fetch"],
      description:
        "Use this when you need a web page's raw text: pass a public URL, get the live page's own content (scripts and markup stripped) up to your max_chars budget — no browser, no LLM rewriting, no key, no signup. x402 per-call USDC; unreachable or effectively-empty pages are never charged.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "page-read",
          price: PAGEREAD_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {url (public http(s)), max_chars? (1000-24000, default 12000)}. truncated=true marks a cap at your max_chars; <200-char pages return 502 uncharged.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(prDiscovery),
    },
  },
  resourceServer,
  ),
);
