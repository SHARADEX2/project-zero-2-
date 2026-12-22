/**
 * x402-protected API: Price Intel (SKU SB-08, s407 controller-side build 2026-12-16;
 * spec source: mission/sku-build-queue.json).
 *
 *   POST /api/x402/price-intel
 *   Content-Type: application/json
 *   Body: { "category": "media", "price_usd": 0.03 }
 *
 * Cross-ecosystem price benchmarking for marketplaces and listers: pulls the live
 * facilitator discovery census (shared 1h cache) and returns a price distribution
 * for a category (min/p25/median/p75/p90/max/mean), where a given price lands
 * (percentile + verdict) and example listings — the pricing research operators
 * currently do by hand.
 *
 * Priced $0.04. Settlement happens ONLY after a <400 response. Only deadline
 * overrun (504) and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_PRICEINTEL_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generatePriceIntel,
  PriceIntelError,
} from "@/lib/price-intel";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/price-intel`;
const TOTAL_BUDGET_MS = 90_000;
const MAX_BODY_BYTES = 4_096;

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

  if (body.category !== undefined && typeof body.category !== "string") {
    return jsonError(400, { error: "invalid_category", detail: "category must be a string (search | content | data | media | infra | code, or omitted for all)" });
  }
  if (body.price_usd !== undefined && (typeof body.price_usd !== "number" || !isFinite(body.price_usd) || body.price_usd < 0)) {
    return jsonError(400, { error: "invalid_price", detail: "price_usd must be a non-negative number" });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`pint:ip:${ip}`, 6, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`pint:iph:${ip}`, 20, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`pint:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(1)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 30 }, 30);
  }

  try {
    const report = await generatePriceIntel(
      {
        category: typeof body.category === "string" ? body.category : undefined,
        price_usd: typeof body.price_usd === "number" ? body.price_usd : undefined,
      },
      TOTAL_BUDGET_MS,
    );
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof PriceIntelError) {
      if (e.stage === "internal") {
        return jsonError(400, { error: "invalid_input", detail: e.message });
      }
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      return jsonError(502, { error: "upstream_failed", stage: e.stage, detail: e.message });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const pintDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { category: "media", price_usd: 0.03 },
  inputSchema: {
    type: "object",
    properties: {
      category: { type: "string", enum: ["search", "content", "data", "media", "infra", "code"], description: "omit for all categories" },
      price_usd: { type: "number", description: "your price to position against the distribution" },
    },
  },
  output: {
    example: {
      ok: true,
      sku: "price-intel",
      category: "media",
      census: { rows_scanned: 18402, hosts_seen: 1988, pulled_at: "2026-12-16T00:00:00.000Z", complete: true },
      distribution: { n: 1240, min_usd: 0.001, p25: 0.005, median: 0.02, p75: 0.03, p90: 0.05, max_usd: 0.5, mean_usd: 0.028 },
      all_categories: { media: 1240, data: 3200, content: 2800, search: 1900, infra: 2600, code: 800, other: 5800 },
      price_position: { price_usd: 0.03, percentile_cheaper: 74.5, cheaper_count: 924, n: 1240, verdict: "competitive", nearest_neighbors: [{ resource: "https://…/image", price_usd: 0.03 }] },
      examples: [{ resource: "https://…/image", host: "img.example.com", service_name: "Image Gen", price_usd: 0.5, category: "media" }],
      generated_at: "2026-12-16T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "price-intel",
  withX402(
  handler,
  {
    "/api/x402/price-intel": {
      accepts: x402Accepts(X402_PRICEINTEL_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Price Intel — Cross-ecosystem price benchmarking from the live facilitator discovery census: category price distribution (min/p25/median/p75/p90/max), your price's percentile position + competitive verdict, example listings — set listing prices with evidence, $0.04/call",
      tags: ["price-intel", "x402", "pricing", "benchmark", "marketplace", "usdc", "base"],
      description:
        "Marketplace pricing analytics: category price distribution from the live discovery census, percentile positioning for your price, competitive verdict. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "price-intel",
          price: X402_PRICEINTEL_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(pintDiscovery),
    },
  },
  resourceServer,
  ),
);
