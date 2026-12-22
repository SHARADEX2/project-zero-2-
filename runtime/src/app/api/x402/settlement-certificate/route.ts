/**
 * x402-protected API: Settlement Certificate (SKU SB-06, s407 controller-side build
 * 2026-12-16; spec source: mission/sku-build-queue.json).
 *
 *   POST /api/x402/settlement-certificate
 *   Content-Type: application/json
 *   Body: { "txid": "0x...", "expected": { "pay_to": "0x...", "amount_usd": 0.05 } }
 *
 * Turns a Base txid into a machine-readable settlement certificate: receipt status,
 * USDC Transfer decode (from/to/amount), block time, confirmations, explorer link,
 * and match verdicts against an expected payTo/amount — the receipt artifact
 * marketplaces and buyers need for disputes, refunds and ticket closure.
 *
 * Priced $0.03. Settlement happens ONLY after a <400 response. A not-found txid is
 * reported inside the certificate flow only when the RPC proves it; RPC outage (502),
 * deadline overrun (504) and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_SETCERT_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateSettlementCertificate,
  SettlementCertError,
} from "@/lib/settlement-certificate";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/settlement-certificate`;
const TOTAL_BUDGET_MS = 45_000;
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

const TXID_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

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

  if (typeof body.txid !== "string" || !TXID_RE.test(body.txid.trim())) {
    return jsonError(400, { error: "invalid_txid", detail: "txid must be a 32-byte 0x-prefixed hex transaction hash" });
  }
  const expected = body.expected ?? undefined;
  if (expected !== undefined && (typeof expected !== "object" || Array.isArray(expected))) {
    return jsonError(400, { error: "invalid_expected", detail: "expected must be an object {pay_to?, amount_usd?}" });
  }
  const exp = expected as { pay_to?: unknown; amount_usd?: unknown } | undefined;
  if (exp?.pay_to !== undefined && (typeof exp.pay_to !== "string" || !EVM_ADDRESS.test(exp.pay_to.trim()))) {
    return jsonError(400, { error: "invalid_expected_pay_to", detail: "expected.pay_to must be a 20-byte 0x-prefixed EVM address" });
  }
  if (exp?.amount_usd !== undefined && (typeof exp.amount_usd !== "number" || !isFinite(exp.amount_usd) || exp.amount_usd < 0)) {
    return jsonError(400, { error: "invalid_expected_amount", detail: "expected.amount_usd must be a non-negative number" });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`setc:ip:${ip}`, 30, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`setc:iph:${ip}`, 120, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`setc:global`, 300, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 10 }, 10);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const cert = await generateSettlementCertificate(
      {
        txid: (body.txid as string).trim(),
        expected:
          exp?.pay_to !== undefined || exp?.amount_usd !== undefined
            ? {
                pay_to: typeof exp?.pay_to === "string" ? exp.pay_to.trim() : undefined,
                amount_usd: typeof exp?.amount_usd === "number" ? exp.amount_usd : undefined,
              }
            : undefined,
      },
      deadline,
    );
    return NextResponse.json(cert, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof SettlementCertError) {
      if (e.stage === "not_found") {
        // Honest 200 response: the certificate flow found the tx absent — report, never charge-shield an error.
        return NextResponse.json(
          {
            error: "transaction_not_found",
            detail: e.message,
            note: "The txid was not found on Base (wrong network or not yet mined). No certificate issued.",
          },
          { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
        );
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

const setcDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { txid: "0x1111111111111111111111111111111111111111111111111111111111111111" },
  inputSchema: {
    type: "object",
    properties: {
      txid: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
      expected: {
        type: "object",
        properties: {
          pay_to: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
          amount_usd: { type: "number" },
        },
        description: "optional dispute-match expectations: expected payTo and/or settled amount in USDC",
      },
    },
    required: ["txid"],
  },
  output: {
    example: {
      txid: "0xabc…",
      verified: true,
      settled: true,
      block_number: 70331893,
      block_time_iso: "2026-12-14T13:59:14.000Z",
      confirmations: 54900,
      transfers: [{ contract: "0x8335…2913", from: "0x20bb…", to: "0xd6DF…", amount_usdc: 0.05, is_usdc: true }],
      primary_transfer: { contract: "0x8335…2913", from: "0x20bb…", to: "0xd6DF…", amount_usdc: 0.05, is_usdc: true },
      explorer_url: "https://basescan.org/tx/0xabc…",
      match: { pay_to_match: true, amount_match: true },
      checks: [{ code: "RECEIPT_STATUS", ok: true, detail: "status 0x1 — transaction succeeded on Base" }],
      generated_at: "2026-12-16T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "settlement-certificate",
  withX402(
  handler,
  {
    "/api/x402/settlement-certificate": {
      accepts: x402Accepts(X402_SETCERT_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Settlement Certificate — Turn a Base txid into a machine-readable x402 settlement receipt: status, USDC transfer decode (from/to/amount), block time, confirmations, Basescan link, match verdicts against an expected payTo/amount — dispute and refund evidence in one paid call, $0.03/call",
      tags: ["settlement-certificate", "x402", "receipt", "dispute", "usdc", "base", "onchain"],
      description:
        "On-chain settlement receipt for x402 payments: txid in, machine-readable certificate out (status, USDC decode, block time, confirmations, explorer link, payTo/amount match). No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "settlement-certificate",
          price: X402_SETCERT_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(setcDiscovery),
    },
  },
  resourceServer,
  ),
);
