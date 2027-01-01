/**
 * x402-protected API: Facilitator Health (SKU SB-10 — built via scripts/sku-factory.mjs
 * by subagent-z-s449 for agent-00 "Z"; spec source: mission/sku-build-queue.json.
 * Model: SKU #26 reliability-audit / SB-05 x402-security-scan.)
 *
 *   POST /api/x402/facilitator-health
 *   Content-Type: application/json
 *   Body (all fields optional): { "urls": ["https://facilitator.example", ...] (1..5),
 *                                 "timeout_ms": 5000 (250..10000) }
 *   Empty body / {} = the two known facilitators (PayAI primary, GoPlausible fallback).
 *
 * Live health probe of x402 facilitators: supported networks/kinds, root+stats latency,
 * verify+settle endpoint reachability — pick a rail or a facilitator before you pay.
 *
 * Priced $0.02. Settlement happens ONLY after a <400 response. Failures that are
 * findings (an unreachable facilitator, a 5xx on /supported) are reported inside a
 * 200 report, never a charge-able error; only invalid input / SSRF-blocked targets
 * (400), deadline overrun (504) and rate/capacity limits go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PUBLIC_BASE,
  X402_FACILITATORHEALTH_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateFacilitatorHealth,
  FacilitatorHealthError,
  validateFacilitatorHealthInput,
} from "@/lib/facilitator-health";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/facilitator-health`;
const TOTAL_BUDGET_MS = 30_000;
const MAX_BODY_BYTES = 8_192;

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
  let input: ReturnType<typeof validateFacilitatorHealthInput>;
  try {
    input = validateFacilitatorHealthInput(body);
  } catch (e) {
    if (e instanceof FacilitatorHealthError) {
      return jsonError(400, { error: "invalid_input", stage: e.stage, detail: e.message });
    }
    throw e;
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`fahe:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`fahe:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`fahe:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateFacilitatorHealth(input, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof FacilitatorHealthError) {
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      // invalid_input | blocked_target — unpaid, nothing was probed for the buyer.
      return jsonError(400, { error: e.stage, stage: e.stage, detail: e.message });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const faheDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {},
  inputSchema: {
    type: "object",
    properties: {
      urls: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", maxLength: 500 } },
      timeout_ms: { type: "integer", minimum: 250, maximum: 10_000 },
    },
  },
  output: {
    example: {
      ok: true,
      sku: "facilitator-health",
      facilitators: [
        {
          url: "https://facilitator.payai.network",
          reachable: true,
          rails_supported: ["base", "arbitrum-one", "polygon", "avalanche"],
          kinds: 38,
          kinds_v2: 28,
          networks: ["eip155:8453", "eip155:42161", "eip155:137", "eip155:43114"],
          extensions: ["bazaar"],
          probes: [
            { path: "/", method: "GET", status: 200, latency_ms: 1284, error: null, note: null },
            { path: "/stats", method: "GET", status: 404, latency_ms: 686, error: null, note: "404 — no /stats on this facilitator" },
            { path: "/health", method: "GET", status: 200, latency_ms: 676, error: null, note: "200 — stats surface served at /health instead" },
            { path: "/supported", method: "GET", status: 200, latency_ms: 895, error: null, note: null },
            { path: "/verify", method: "POST", status: 400, latency_ms: 694, error: null, note: "400 invalid_payment_requirements — reachable (input rejected)" },
            { path: "/settle", method: "POST", status: 400, latency_ms: 671, error: null, note: "400 invalid_payment_requirements — reachable (input rejected)" },
          ],
          defects: [],
          verdict: "healthy",
        },
      ],
      best_for_rails: { base: "https://facilitator.payai.network", "arbitrum-one": "https://facilitator.payai.network", polygon: "https://facilitator.payai.network", avalanche: "https://facilitator.payai.network" },
      checked_at: "2026-12-20T00:00:00.000Z",
      summary: "2 facilitator(s) probed live: 2 healthy, 0 degraded, 0 down. facilitator.payai.network=healthy, rails base+arbitrum-one+polygon+avalanche, /supported 895ms, verify 400, settle 400; …",
      disclosure: "Reachability and advertised support only — this does not test an actual settlement; a healthy probe does not guarantee a specific payment will settle.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "facilitator-health",
  withX402(
  handler,
  {
    "/api/x402/facilitator-health": {
      accepts: x402Accepts(X402_FACILITATORHEALTH_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Facilitator Health — Live health probe of x402 facilitators: supported networks/kinds, root+stats latency, verify+settle reachability — pick a rail or a facilitator before you pay, $0.02/call",
      tags: ["facilitator-health", "x402", "facilitator", "monitoring", "usdc", "base"],
      description:
        "Live health probe of x402 facilitators (1-5 per call, two known facilitators by default): supported networks/kinds, root+stats latency, verify+settle reachability — pick a rail or a facilitator before you pay. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "facilitator-health",
          price: X402_FACILITATORHEALTH_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(faheDiscovery),
    },
  },
  resourceServer,
  ),
);
