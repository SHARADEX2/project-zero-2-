/**
 * x402-protected API: x402 Security Scan (SKU SB-05, s407 controller-side build
 * 2026-12-16; spec source: mission/sku-build-queue.json. Model: SKU #26 reliability-audit).
 *
 *   POST /api/x402/x402-security-scan
 *   Content-Type: application/json
 *   Body: { "targets": ["https://...", ...] (1-10 URLs, required) }
 *
 * Multi-vector security posture pass for paid endpoints: TLS enforcement, x402
 * challenge hygiene (payTo validity, network format, version), advertised-vs-charged
 * price drift, security headers, discovery surfaces — severity-ranked findings,
 * posture score, remediation checklist.
 *
 * Priced $0.05. Settlement happens ONLY after a <400 response. Failures that are
 * findings are reported, never a charge-able error; only deadline overrun (504)
 * and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_SECSCAN_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateSecurityScan,
  SecurityScanError,
} from "@/lib/x402-security-scan";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/x402-security-scan`;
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
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > 10) {
    return jsonError(400, { error: "invalid_targets", detail: "targets must be an array of 1..10 public http(s) endpoint URLs" });
  }
  if (!rawTargets.every((t): t is string => typeof t === "string" && isValidPublicUrlShape(t.trim()))) {
    return jsonError(400, { error: "invalid_target_url", detail: "each target must be a public http(s) URL (<=500 chars, ports 80/443 only, no credentials)" });
  }
  const targets = rawTargets.map((t) => t.trim());

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`secs:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`secs:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("secs:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateSecurityScan({ targets }, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof SecurityScanError) {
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

const secsDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { targets: ["https://api.example.com/x402/research"] },
  inputSchema: {
    type: "object",
    properties: {
      targets: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 500 } },
    },
    required: ["targets"],
  },
  output: {
    example: {
      ok: true,
      sku: "x402-security-scan",
      targets: [
        {
          url: "https://api.example.com/x402/research",
          reachable: true,
          challenge_present: true,
          price_charged: "0.05",
          price_advertised: "$0.05",
          price_drift: false,
          tls_enforced: true,
          payto_risk_flags: [],
          discovery: { llms_txt: true, well_known_x402: true },
          findings: [{ code: "NO_HSTS", severity: "low", detail: "no Strict-Transport-Security header on the paid route" }],
          score: 95,
          verdict: "pass",
        },
      ],
      fleet: { score: 95, verdict: "pass", pass_count: 1, warn_count: 0, fail_count: 0, unreachable_count: 0, high_severity_findings: 0 },
      remediation_checklist: ["All targets passed the security posture pass — no repairs needed this scan."],
      generated_at: "2026-12-16T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "x402-security-scan",
  withX402(
  handler,
  {
    "/api/x402/x402-security-scan": {
      accepts: x402Accepts(X402_SECSCAN_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "x402 Security Scan — Multi-vector security posture pass for paid endpoints: TLS enforcement, x402 challenge hygiene (payTo validity, network format, version), advertised-vs-charged price drift, security headers, discovery surfaces — severity-ranked findings, posture score, remediation checklist, $0.05/call",
      tags: ["x402-security-scan", "x402", "security", "audit", "usdc", "base"],
      description:
        "Multi-vector security posture pass for paid endpoints (up to 10 in one call): TLS, challenge hygiene, payTo risk flags, price drift vs your own catalog, security headers, discovery surfaces. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "x402-security-scan",
          price: X402_SECSCAN_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(secsDiscovery),
    },
  },
  resourceServer,
  ),
);
