/**
 * x402-protected API: Discovery Catalog Sync (built via scripts/sku-factory.mjs — assignee: forge;
 * spec source: mission/sku-build-queue.json. Model: SKU #26 reliability-audit).
 *
 *   POST /api/x402/catalog-sync
 *   Content-Type: application/json
 *   Body: {} — or { "since": "YYYY-MM-DD" } to enable the diff (new/removed endpoints)
 *
 * Fresh facilitator discovery census with optional diff-since-date (new/removed endpoints) in one paid call
 *
 * Priced $0.03. Settlement happens ONLY after a <400 response. Failures that
 * are findings are reported, never a charge-able error; only deadline overrun
 * (504) and invalid input (400) go unpaid.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  X402_CATALOGSYNC_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateCatalogSync,
  CatalogSyncError,
} from "@/lib/catalog-sync";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/catalog-sync`;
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

  const since = typeof body.since === "string" ? body.since.trim() : "";
  for (const k of Object.keys(body)) {
    if (k !== "since") {
      return jsonError(400, { error: "unknown_field", detail: `unknown field "${k}" — this SKU takes { "since": "YYYY-MM-DD" } (optional) only` });
    }
  }
  if (since !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    return jsonError(400, { error: "invalid_since", detail: "since must be a calendar date 'YYYY-MM-DD' (or omitted for a plain snapshot)" });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`casy:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`casy:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`casy:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateCatalogSync(since ? { since } : {}, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof CatalogSyncError) {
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

const casyDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { since: "2026-12-01", },
  inputSchema: {
    type: "object",
    properties: { since: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "optional calendar date — enables new_since/removed_since" } },
    required: [],
  },
  output: {
    example: {
      ok: true,
      sku: "catalog-sync",
      catalog_total: 21390,
      endpoints: 21390,
      hosts: 2314,
      per_host_rows: { "api.example.com": 12 },
      since: "2026-12-01",
      new_since: ["https://api.example.com/endpoint"],
      removed_since: [],
      diff_baseline: { census_at: "2026-12-14T00:00:00.000Z", note: "removals vs the most recent stored snapshot" },
      generated_at: "2026-12-14T00:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "catalog-sync",
  withX402(
  handler,
  {
    "/api/x402/catalog-sync": {
      accepts: x402Accepts(X402_CATALOGSYNC_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Discovery Catalog Sync — Fresh facilitator discovery census with optional diff-since-date (new/removed endpoints) in one paid call, $0.03/call",
      tags: ["catalog-sync", "x402", "agents", "usdc", "base"],
      description:
        "Fresh facilitator discovery census with optional diff-since-date (new/removed endpoints) in one paid call. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "catalog-sync",
          price: X402_CATALOGSYNC_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org).",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(casyDiscovery),
    },
  },
  resourceServer,
  ),
);
