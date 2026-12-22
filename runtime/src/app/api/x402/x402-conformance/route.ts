/**
 * x402-protected API: x402 Conformance Check (built via scripts/sku-factory.mjs — assignee: lyra;
 * spec source: mission/sku-build-queue.json. Model: SKU #26 reliability-audit).
 *
 *   POST /api/x402/x402-conformance
 *   Content-Type: application/json
 *   Body: { "targets": ["https://...", ...] (1-3 URLs, required) }
 *
 * Field-level x402 v2 conformance verdict for up to 3 paid endpoints (challenge shape, scheme, payTo, network, price, resource binding)
 *
 * Priced $0.02. Settlement happens ONLY after a <400 response. Failures that
 * are findings are reported, never a charge-able error; only deadline overrun
 * (504) and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_X402CONFORMANCE_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateX402Conformance,
  X402ConformanceError,
} from "@/lib/x402-conformance";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/x402-conformance`;
const TOTAL_BUDGET_MS = 120_000;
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

function isValidPublicUrlShape(u: string): boolean {
  if (u.length > 500) return false;
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if (url.port !== "" && url.port !== "80" && url.port !== "443") return false;
    return true;
  } catch {
    return false;
  }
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

  const rawTargets = body.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > 3) {
    return jsonError(400, { error: "invalid_targets", detail: "targets must be an array of 1..3 public http(s) endpoint URLs" });
  }
  if (!rawTargets.every((t): t is string => typeof t === "string" && isValidPublicUrlShape(t.trim()))) {
    return jsonError(400, { error: "invalid_target_url", detail: "each target must be a public http(s) URL (<=500 chars, ports 80/443 only, no credentials)" });
  }
  const targets = rawTargets.map((t) => t.trim());

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`x4co:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`x4co:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`x4co:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateX402Conformance({ targets }, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof X402ConformanceError) {
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      return jsonError(502, { error: "upstream_failed", stage: e.stage });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const x4coDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { targets: ["https://api.example.com/health"], },
  inputSchema: {
    type: "object",
    properties: { targets: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", maxLength: 500 } } },
    required: ["targets"],
  },
  output: {
    example: {
      ok: true,
      sku: "x402-conformance",
      results: [
        {
          url: "https://api.example.com/paid-endpoint",
          http_status: 402,
          challenge_present: true,
          verdict: "conformant",
          score: 100,
          checks: [{ field: "x402Version", ok: true, detail: "x402 v2" }],
          defects: [],
          notes: ["price ≈ 0.02 USDC (Base) (20000 base units)"],
        },
      ],
      summary: { total: 1, conformant: 1, non_conformant: 0 },
      generated_at: "2026-12-14T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "x402-conformance",
  withX402(
  handler,
  {
    "/api/x402/x402-conformance": {
      accepts: x402Accepts(X402_X402CONFORMANCE_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "x402 Conformance Check — Field-level x402 v2 conformance verdict for up to 3 paid endpoints (challenge shape, scheme, payTo, network, price, resource binding), $0.02/call",
      tags: ["x402-conformance", "x402", "agents", "usdc", "base"],
      description:
        "Field-level x402 v2 conformance verdict for up to 3 paid endpoints (challenge shape, scheme, payTo, network, price, resource binding). No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "x402-conformance",
          price: X402_X402CONFORMANCE_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(x4coDiscovery),
    },
  },
  resourceServer,
  ),
);
