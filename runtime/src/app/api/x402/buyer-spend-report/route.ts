/**
 * x402-protected API: Buyer Spend Report (SKU SB-07, s407 controller-side build
 * 2026-12-16; spec source: mission/sku-build-queue.json).
 *
 *   POST /api/x402/buyer-spend-report
 *   Content-Type: application/json
 *   Body: { "address": "0x...", "lookback_blocks": 20000, "budget_usd": 0.50 }
 *
 * Buyer-side budget analytics for x402 agents: scans USDC transfers FROM a buyer
 * address on Base (chunked eth_getLogs), aggregates per-payee spend, computes
 * run-rate, flags concentration, and returns a budget verdict — the analysis
 * agent operators currently do by hand across explorers and spreadsheets.
 *
 * Priced $0.04. Settlement happens ONLY after a <400 response. Honest-coverage
 * contract: the response states exactly which block range was scanned.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_SPENDREPORT_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateSpendReport,
  SpendReportError,
} from "@/lib/buyer-spend-report";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/buyer-spend-report`;
const TOTAL_BUDGET_MS = 120_000;
const MAX_BODY_BYTES = 4_096;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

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

  if (typeof body.address !== "string" || !EVM_ADDRESS.test(body.address.trim())) {
    return jsonError(400, { error: "invalid_address", detail: "address must be a 20-byte 0x-prefixed EVM address" });
  }
  if (body.lookback_blocks !== undefined && (typeof body.lookback_blocks !== "number" || !Number.isInteger(body.lookback_blocks) || body.lookback_blocks < 1 || body.lookback_blocks > 2_000_000)) {
    return jsonError(400, { error: "invalid_lookback", detail: "lookback_blocks must be an integer in [1, 2000000]" });
  }
  if (body.budget_usd !== undefined && (typeof body.budget_usd !== "number" || !isFinite(body.budget_usd) || body.budget_usd <= 0)) {
    return jsonError(400, { error: "invalid_budget", detail: "budget_usd must be a positive number" });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`spnd:ip:${ip}`, 6, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`spnd:iph:${ip}`, 20, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`spnd:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(1)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 30 }, 30);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateSpendReport(
      {
        address: (body.address as string).trim(),
        lookback_blocks: typeof body.lookback_blocks === "number" ? body.lookback_blocks : undefined,
        budget_usd: typeof body.budget_usd === "number" ? body.budget_usd : undefined,
      },
      deadline,
    );
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof SpendReportError) {
      if (e.stage === "input") {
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

const spndDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { address: "0x1111111111111111111111111111111111111111", lookback_blocks: 20000, budget_usd: 0.5 },
  inputSchema: {
    type: "object",
    properties: {
      address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
      lookback_blocks: { type: "integer", minimum: 1, maximum: 2000000, description: "block window to scan (default ~20000 ≈ 1h; deadline-guarded)" },
      budget_usd: { type: "number", description: "optional budget cap for the verdict (USDC)" },
    },
    required: ["address"],
  },
  output: {
    example: {
      ok: true,
      sku: "buyer-spend-report",
      address: "0xabc…",
      window: { requested_blocks: 20000, scanned_from_block: 70860000, scanned_to_block: 70880000, blocks_scanned: 20000, coverage_note: "full requested window scanned (20000 blocks)" },
      totals: { spent_usdc: 0.12, transactions: 3, unique_payees: 2, avg_per_call_usdc: 0.04, run_rate_usdc_per_hour: 0.0648 },
      top_payees: [{ payee: "0xd6DF…", total_usdc: 0.1, calls: 2, first_seen_block: 70861001, last_seen_block: 70862100 }],
      budget_verdict: { budget_usd: 0.5, spent: 0.12, utilization: 0.24, verdict: "under_budget" },
      flags: [],
      generated_at: "2026-12-16T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "buyer-spend-report",
  withX402(
  handler,
  {
    "/api/x402/buyer-spend-report": {
      accepts: x402Accepts(X402_SPENDREPORT_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Buyer Spend Report — Buyer-side budget analytics for x402 agents: scan USDC transfers FROM a buyer address on Base, per-payee aggregation, run-rate, concentration flags and a budget verdict — the spend audit agent operators do by hand, $0.04/call",
      tags: ["buyer-spend-report", "x402", "budget", "spend", "usdc", "base", "onchain"],
      description:
        "Agent-spend analytics: per-payee USDC spend aggregation, run-rate, concentration flags, optional budget verdict. Honest block-window coverage in every response. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "buyer-spend-report",
          price: X402_SPENDREPORT_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(spndDiscovery),
    },
  },
  resourceServer,
  ),
);
