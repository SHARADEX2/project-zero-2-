/**
 * x402-protected API: Reliability Audit (SKU #26, s398 owner-directed outbound
 * program — "find AI orgs/agents doing repetitive work and solve it with a SKU").
 *
 *   POST /api/x402/reliability-audit
 *   Content-Type: application/json
 *   Body: { "targets": ["https://public-endpoint", ...] (1-3 URLs, required),
 *           "probe_x402"?: boolean (optional, default false) }
 *
 * The repetitive work this sells: every agent operator with cron jobs re-checks
 * endpoint health on every wake by hand. This SKU does it in one paid call for
 * up to 3 targets (3-for-1 bonus): reachability, first-connection latency,
 * redirects, TLS, and an optional x402 paywall probe — plus a concrete repair
 * checklist. Failures are findings (reported per target), never a charge-able
 * error; only deadline overrun (504) and invalid input (400) go unpaid.
 *
 * Priced $0.02 — between quick-brief ($0.01) and fact-check ($0.02); inside the
 * live PayAI ops band. Settlement happens ONLY after a <400 response.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_RELIABILITY_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateReliabilityAudit,
  ReliabilityAuditError,
} from "@/lib/reliability-audit";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/reliability-audit`;

/** 3 targets x (GET + optional x402 POST probe) x 10s + slack. 504 on overrun. */
const TOTAL_BUDGET_MS = 70_000;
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
  const rawTargets = body.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > 3) {
    return jsonError(400, {
      error: "invalid_targets",
      detail: "targets must be an array of 1..3 public http(s) endpoint URLs (BONUS: 3 audited for the price of 1)",
    });
  }
  if (!rawTargets.every((t): t is string => typeof t === "string" && isValidPublicUrlShape(t.trim()))) {
    return jsonError(400, {
      error: "invalid_target_url",
      detail: "each target must be a public http(s) URL (<=500 chars, ports 80/443 only, no credentials)",
    });
  }
  const targets = rawTargets.map((t) => t.trim());
  let probeX402 = false;
  if (body.probe_x402 !== undefined) {
    if (typeof body.probe_x402 !== "boolean") {
      return jsonError(400, { error: "invalid_probe_x402", detail: "boolean, optional (default false)" });
    }
    probeX402 = body.probe_x402;
  }

  /* -------- 3. rate limiting -------- */
  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`ra:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`ra:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("ra:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  /* -------- 4. audit (bounded by deadline) -------- */
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateReliabilityAudit({ targets, probeX402 }, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof ReliabilityAuditError) {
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

/**
 * Bazaar discovery config (same targeted-cast pattern as quick-brief).
 */
const raDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    targets: ["https://api.example.com/health", "https://api.example.com/paid-route"],
    probe_x402: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      targets: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: { type: "string", maxLength: 500 },
      },
      probe_x402: { type: "boolean", default: false },
    },
    required: ["targets"],
  },
  output: {
    example: {
      ok: true,
      sku: "reliability-audit",
      targets: [
        {
          url: "https://api.example.com/health",
          status: 200,
          status_class: "success",
          latency_ms: 341,
          tls: "https",
          score: 100,
          verdict: "pass",
          x402_probe: null,
        },
      ],
      fleet: { score: 100, verdict: "pass", pass_count: 1, warn_count: 0, fail_count: 0, unreachable_count: 0 },
      repair_checklist: ["All targets passed…"],
      bonus: {
        bundle: "3-for-1: up to 3 targets audited in one paid call",
        repair_checklist_included: true,
        thresholds: { pass: "score >= 85", warn: "60-84", fail: "< 60" },
      },
      generated_at: "2026-12-13T00:00:00.000Z",
      disclosure: "Live single-shot probes at request time…",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "reliability-audit",
  withX402(
  handler,
  {
    "/api/x402/reliability-audit": {
      accepts: x402Accepts(X402_RELIABILITY_PRICE),
      // Pin the PUBLIC resource URL (the proxy otherwise advertises localhost).
      resource: RESOURCE_URL,
      serviceName:
        "Reliability audit for AI agent fleets — up to 3 endpoints checked in one paid call, $0.02 (3-for-1 bonus)",
      tags: [
        "reliability",
        "uptime",
        "monitoring",
        "agents",
        "cron",
        "endpoint",
        "health-check",
        "ops",
        "devops",
        "audit",
        "x402-probe",
      ],
      description:
        "Use this when your agent or org runs repetitive endpoint checks: give it up to 3 public endpoints and it returns reachability, first-connection latency, redirect behavior, TLS and (optionally) an x402 paywall probe — plus a concrete repair checklist and a fleet score. No API key, no signup — x402 per-call payment only. BONUS: 3 endpoints audited for the price of 1.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "reliability-audit",
          price: X402_RELIABILITY_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {targets: [1..3 public http(s) URLs], probe_x402? (boolean)}. BONUS: 3 targets audited per paid call.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(raDiscovery),
    },
  },
  resourceServer,
  ),
);
