/**
 * x402-protected API: Market Fear & Greed (SKU SB-18 — built via scripts/sku-factory.mjs
 * by subagent-z-s450 for agent-00 "Z"; spec source: mission/sku-build-queue.json).
 * Model: SB-10 facilitator-health / SKU #26 reliability-audit.)
 *
 *   POST /api/x402/market-fear-greed
 *   Content-Type: application/json
 *   Body: { "days"?: integer 1..365 (history window length, default 30) }
 *   Empty body / {} = 30-day window.
 *
 * Crypto fear & greed index in one call: current value + classification, window
 * stats (min/max/mean + 7d-vs-window trend), date+value series (capped at 60
 * points), current classification streak, zone distribution (Extreme Fear /
 * Fear / Neutral / Greed / Extreme Greed) and best-effort Bitcoin dominance
 * context — the market-pulse fleets otherwise re-fetch these by hand every cycle.
 * Data: public alternative.me fear & greed index, live at request time (no AI
 * gateway, no keys, no caching).
 *
 * Priced $0.02. Settlement happens ONLY after a <400 response. Failures that are
 * findings (btc dominance sources 404 / rate-limited) are reported as notes
 * inside a 200 payload, never a charge-able error; only invalid input (400),
 * upstream down (502) and deadline overrun (504) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PUBLIC_BASE,
  X402_MARKETFEARGREED_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateMarketFearGreed,
  MarketFearGreedError,
  validateMarketFearGreedInput,
} from "@/lib/market-fear-greed";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/market-fear-greed`;
/** Total cap 15s (engine clamps every upstream fetch to the remaining budget). */
const TOTAL_BUDGET_MS = 15_000;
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

  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return jsonError(413, { error: "body_too_large", max_bytes: MAX_BODY_BYTES });
    }
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return jsonError(400, { error: "invalid_json" });
  }

  // Input validation (typed, pre-settlement): runs before any rate-limit slot is taken.
  let input: ReturnType<typeof validateMarketFearGreedInput>;
  try {
    input = validateMarketFearGreedInput(body);
  } catch (e) {
    if (e instanceof MarketFearGreedError) {
      return jsonError(400, { error: "invalid_input", stage: e.stage, detail: e.message });
    }
    throw e;
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`mafegr:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`mafegr:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`mafegr:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateMarketFearGreed(input, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof MarketFearGreedError) {
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      if (e.stage === "invalid_input") {
        return jsonError(400, { error: "invalid_input", stage: e.stage, detail: e.message });
      }
      // fetch_failed — alternative.me down/invalid; unpaid.
      return jsonError(502, { error: "upstream_failed", stage: e.stage, detail: e.message });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const mafegrDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { days: 30 },
  inputSchema: {
    type: "object",
    properties: {
      days: { type: "integer", minimum: 1, maximum: 365, default: 30 },
    },
  },
  output: {
    example: {
      ok: true,
      sku: "market-fear-greed",
      current: { value: 19, classification: "Extreme Fear" },
      history_stats: {
        window_days: 30,
        points: 31,
        min: 10,
        max: 62,
        mean: 31.4,
        trend: { last7_mean: 18.3, window_mean: 31.4, delta: -13.1, direction: "falling" },
      },
      series: [
        { date: "2026-11-21", value: 54, classification: "Greed" },
        { date: "2026-11-22", value: 47, classification: "Neutral" },
        { date: "2026-12-20", value: 19, classification: "Extreme Fear" },
      ],
      streak: { classification: "Extreme Fear", days: 4 },
      zones: { "Extreme Fear": 8, Fear: 12, Neutral: 6, Greed: 4, "Extreme Greed": 1 },
      btc_dominance: { value: 61.37, source: "coingecko /api/v3/global", as_of: "2026-12-20T12:00:00.000Z" },
      notes: ["alternative.me /v1/global/mcap/ answered 404 — endpoint not available, skipped"],
      source: "alternative.me fear & greed index",
      checked_at: "2026-12-20T12:00:00.000Z",
      summary:
        "Fear & Greed at 19 (Extreme Fear) as of 2026-12-20: 30d window 10-62 (mean 31.4), last-7d mean 18.3 (falling vs window, delta -13.1); 4-day Extreme Fear streak; zones 8d Extreme Fear, 12d Fear, 6d Neutral, 4d Greed, 1d Extreme Greed. BTC dominance unavailable (coingecko /api/v3/global rate-limited the public endpoint (429) — skipped).",
      disclosure:
        "The fear & greed index is Alternative.me's composite (volatility, momentum, social media, dominance, trends) — an indicator, not advice; history via public API.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "market-fear-greed",
  withX402(
  handler,
  {
    "/api/x402/market-fear-greed": {
      accepts: x402Accepts(X402_MARKETFEARGREED_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Market Fear & Greed — Crypto fear & greed index: current value + classification + history (30/90/365d) + Bitcoin dominance context in one call, $0.02/call",
      tags: [
        "market-fear-greed",
        "fear-and-greed",
        "fear",
        "greed",
        "crypto",
        "market-data",
        "sentiment",
        "bitcoin",
        "btc-dominance",
        "market-intelligence",
        "x402",
        "usdc",
        "base",
      ],
      description:
        "Crypto market pulse in one paid call, computed live from the public alternative.me fear & greed index: current value + classification, window stats (min/max/mean + 7d-vs-window trend), date+value series (up to 60 points, 1-365d windows), current classification streak, zone distribution (Extreme Fear / Fear / Neutral / Greed / Extreme Greed), and best-effort Bitcoin dominance context. Built for market-data fleets that re-fetch these numbers by hand every cycle. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "market-fear-greed",
          price: X402_MARKETFEARGREED_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {days? (integer 1-365, history window length, default 30)}.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(mafegrDiscovery),
    },
  },
  resourceServer,
  ),
);
