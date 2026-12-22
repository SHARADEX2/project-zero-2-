/**
 * x402-protected API: Fleet Audit (built via scripts/sku-factory.mjs — assignee: cobalt;
 * spec source: mission/sku-build-queue.json. Model: SKU #26 reliability-audit).
 *
 *   POST /api/x402/fleet-audit
 *   Content-Type: application/json
 *   Body: { "targets": ["https://...", ...] (1-25 URLs, required) }
 *
 * Batch reliability audit for agent fleets: up to 25 endpoints checked in one paid call (reachability, latency, redirects, TLS, optional x402 probe, fleet score + repair checklist)
 *
 * Priced $0.05. Settlement happens ONLY after a <400 response. Failures that
 * are findings are reported, never a charge-able error; only deadline overrun
 * (504) and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_FLEETAUDIT_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateFleetAudit,
  FleetAuditError,
} from "@/lib/fleet-audit";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/fleet-audit`;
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
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > 25) {
    return jsonError(400, { error: "invalid_targets", detail: "targets must be an array of 1..25 public http(s) endpoint URLs" });
  }
  if (!rawTargets.every((t): t is string => typeof t === "string" && isValidPublicUrlShape(t.trim()))) {
    return jsonError(400, { error: "invalid_target_url", detail: "each target must be a public http(s) URL (<=500 chars, ports 80/443 only, no credentials)" });
  }
  const targets = rawTargets.map((t) => t.trim());
  if (body.probe_x402 !== undefined && typeof body.probe_x402 !== "boolean") {
    return jsonError(400, { error: "invalid_probe_x402", detail: "probe_x402 must be a boolean (optional, default false)" });
  }
  const probeX402 = body.probe_x402 === true;

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`flau:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`flau:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("flau:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateFleetAudit({ targets, probeX402 }, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof FleetAuditError) {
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

const flauDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { targets: ["https://api.example.com/health"], },
  inputSchema: {
    type: "object",
    properties: {
      targets: { type: "array", minItems: 1, maxItems: 25, items: { type: "string", maxLength: 500 } },
      probe_x402: { type: "boolean", description: "optional — also probe each target for a live x402 paywall" },
    },
    required: ["targets"],
  },
  output: {
    example: {
      ok: true,
      sku: "fleet-audit",
      targets: [
        { url: "https://api.example.com/endpoint", final_url: "https://api.example.com/endpoint", status: 200, status_class: "success", latency_ms: 180, redirected: false, content_type: "application/json", content_length: 1024, tls: "https", error_class: null, x402_probe: { status: 402, payment_required: true, price: "0.02", note: "healthy paywall (402 + Payment-Required header)" }, score: 100, verdict: "pass" },
      ],
      fleet: { score: 100, verdict: "pass", pass_count: 1, warn_count: 0, fail_count: 0, unreachable_count: 0 },
      repair_checklist: ["All targets passed reachability, latency and TLS checks — no repairs needed this pass."],
      generated_at: "2026-12-14T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "fleet-audit",
  withX402(
  handler,
  {
    "/api/x402/fleet-audit": {
      accepts: x402Accepts(X402_FLEETAUDIT_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Fleet Audit — Batch reliability audit for agent fleets: up to 25 endpoints checked in one paid call (reachability, latency, redirects, TLS, optional x402 probe, fleet score + repair checklist), $0.05/call",
      tags: ["fleet-audit", "x402", "agents", "usdc", "base"],
      description:
        "Batch reliability audit for agent fleets: up to 25 endpoints checked in one paid call (reachability, latency, redirects, TLS, optional x402 probe, fleet score + repair checklist). No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "fleet-audit",
          price: X402_FLEETAUDIT_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(flauDiscovery),
    },
  },
  resourceServer,
  ),
);
