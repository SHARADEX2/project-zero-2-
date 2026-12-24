/**
 * x402-protected API: Price Check (6th SKU, x402-growth s352 — owner directive
 * "increase to 10 from 4" + "upgrade the new SKUs to perform better").
 *
 *   POST /api/x402/price-check
 *   Content-Type: application/json
 *   Body: { "asset": string 2..40 chars, e.g. "BTC", "ethereum", "SOL" (required),
 *           "quote"?: "USD" (only supported quote; default "USD") }
 *
 * Live asset price from fresh web sources: dual search (7-day recency forced),
 * per-source price mentions extracted, then an ENGINE-COMPUTED median with
 * outlier rejection, a spread-based agreement rating (tight/loose/divergent)
 * and per-mention citations. 60s result cache disclosed in the response
 * (cache.hit + age) — repeat buyers get instant responses. Priced $0.01.
 * Settlement happens ONLY after this handler returns <400.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_PRICECHECK_PRICE,
  resourceServer,
  x402Accepts,
} from "@/lib/x402-server";
import {
  BriefEngineError,
  generatePriceCheck,
  type PriceCheckInput,
} from "@/lib/agent-jobs";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/price-check`;
const TOTAL_BUDGET_MS = 45_000;
const MAX_BODY_BYTES = 1_024;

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

  const asset = typeof body.asset === "string" ? body.asset.trim() : "";
  if (asset.length < 2 || asset.length > 40) {
    return jsonError(400, { error: "invalid_asset", detail: "asset must be 2..40 characters (ticker or name)" });
  }
  let quote = "USD";
  if (body.quote !== undefined) {
    if (typeof body.quote !== "string" || body.quote.trim().toUpperCase() !== "USD") {
      return jsonError(400, { error: "invalid_quote", detail: "only quote=USD is supported" });
    }
    quote = "USD";
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`pc:ip:${ip}`, 20, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`pc:iph:${ip}`, 120, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("pc:global", 240, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const input: PriceCheckInput = { asset, quote };
  try {
    const result = await generatePriceCheck(input, deadline);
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

const pcDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { asset: "BTC" },
  inputSchema: {
    type: "object",
    properties: {
      asset: { type: "string", minLength: 2, maxLength: 40 },
      quote: { type: "string", enum: ["USD"] },
    },
    required: ["asset"],
  },
  output: {
    example: {
      ok: true,
      asset: "BTC",
      quote: "USD",
      price: 91234.5,
      price_range: [91000, 91400],
      agreement: "tight",
      change_24h_pct: -1.2,
      mentions: [
        { price: 91250, as_of: "2026-11-14", source_url: "https://example.com/btc", source_title: "Example markets" },
      ],
      cache: { hit: false, age_seconds: 0 },
      generated_at: "2026-11-14T00:00:00.000Z",
      disclosure: "Indicative price aggregated from live web mentions...",
      catalog_url: "https://example-origin/llms.txt",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "price-check",
  withX402(
  handler,
  {
    "/api/x402/price-check": {
      accepts: x402Accepts(X402_PRICECHECK_PRICE),
      resource: RESOURCE_URL,
      serviceName: "Live crypto asset price with median across engines, cited — BTC ETH SOL any token",
      tags: ["price", "price-check", "crypto", "market-data", "live", "usd", "median", "token"],
      description:
        "Use this when your agent needs a current asset price WITH sources: fresh (<=7-day) web mentions are cross-checked into an engine-computed median with a tight/loose/divergent agreement rating, 24h change, and per-mention citations. Indicative web aggregate, not an exchange feed — disclosed as such. Repeat calls within 60s are served from a disclosed cache instantly. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "price-check",
          price: X402_PRICECHECK_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {asset (2-40 chars, e.g. 'BTC'), quote? ('USD')}.",
        },
      }),
      extensions: declareDiscoveryExtension(pcDiscovery),
    },
  },
  resourceServer,
  ),
);
