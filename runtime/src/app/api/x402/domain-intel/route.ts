/**
 * x402-protected API: Domain Intel (SKU SB-14 — built via scripts/sku-factory.mjs
 * by subagent-z-s450 for agent-00 "Z"; spec source: mission/sku-build-queue.json.
 * Model: SKU #26 reliability-audit / SB-10 facilitator-health.)
 *
 *   POST /api/x402/domain-intel
 *   Content-Type: application/json
 *   Body: { "domain": "payai.network" (registered name; scheme/path stripped if
 *                       given; IP literals rejected — required),
 *           "max_records"?: 1..100 (per-type DNS record cap, default 20) }
 *
 * Domain reconnaissance for agents in ONE call instead of a dozen lookups:
 * DNS records (A/AAAA/CNAME apex+www/MX/TXT with SPF+DMARC verdicts/NS), x402
 * surfaces (.well-known/x402 rails+payTo, llms.txt title, agents.json presence),
 * and web posture (root status, redirect chain, https/TLS worked at all).
 *
 * Priced $0.03. Settlement happens ONLY after a <400 response. Failures that are
 * findings (absent records, a dead root, missing surfaces) are reported inside a
 * 200 report, never a charge-able error; only invalid input / SSRF-blocked
 * resolved addresses (400), deadline overrun (504) and rate/capacity limits go
 * unpaid. Total cap 20s.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PUBLIC_BASE,
  X402_DOMAININTEL_PRICE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import {
  generateDomainIntel,
  DomainIntelError,
  validateDomainIntelInput,
} from "@/lib/domain-intel";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/domain-intel`;
const TOTAL_BUDGET_MS = 20_000;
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
  try {
    validateDomainIntelInput(body);
  } catch (e) {
    if (e instanceof DomainIntelError) {
      return jsonError(400, { error: "invalid_input", stage: e.stage, detail: e.message });
    }
    throw e;
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`doin:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`doin:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow(`doin:global`, 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const report = await generateDomainIntel(body, deadline);
    return NextResponse.json(report, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof DomainIntelError) {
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

const doinDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    domain: "payai.network",
    max_records: 20,
  },
  inputSchema: {
    type: "object",
    properties: {
      domain: { type: "string", maxLength: 253, description: "registered domain name; scheme/path stripped if given; IP literals rejected" },
      max_records: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    },
    required: ["domain"],
  },
  output: {
    example: {
      ok: true,
      sku: "domain-intel",
      domain: "payai.network",
      dns: {
        a: ["216.150.1.1"],
        aaaa: [],
        cname: { apex: [], www: ["871a6df52fbe7282.vercel-dns-016.com"] },
        mx: [
          { exchange: "mx.zoho.com", priority: 10 },
          { exchange: "mx2.zoho.com", priority: 20 },
          { exchange: "mx3.zoho.com", priority: 50 },
        ],
        txt: ["v=spf1 include:zoho.com ~all"],
        ns: ["deb.ns.cloudflare.com", "marek.ns.cloudflare.com"],
        spf_pass: true,
        dmarc_present: false,
      },
      x402_surfaces: {
        well_known_x402: null,
        llms_txt: { status: 200, title: "PayAI" },
        agents_json: null,
      },
      web: {
        root_status: 200,
        final_url: "https://payai.network/",
        redirect_chain: [],
        https_ok: true,
      },
      x402_host: true,
      checked_at: "2026-12-31T00:00:00.000Z",
      summary: "payai.network: DNS 1 A, 0 AAAA, CNAME apex 0/www 1, 3 MX, 1 TXT, 2 NS; SPF published, no DMARC. llms.txt (200, \"PayAI\"). https root 200 (no redirect); TLS: https worked.",
      disclosure: "Passive DNS + public file checks only — no port scanning, no subdomain brute-forcing, no WHOIS PII; treat as point-in-time.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "domain-intel",
  withX402(
  handler,
  {
    "/api/x402/domain-intel": {
      accepts: x402Accepts(X402_DOMAININTEL_PRICE),
      resource: RESOURCE_URL,
      serviceName:
        "Domain Intel — Domain reconnaissance for agents: DNS records (A/AAAA/CNAME/MX/TXT/NS + SPF/DMARC verdicts), x402 surfaces (.well-known/x402, llms.txt, agents.json), redirect+TLS posture — one call instead of a dozen lookups, $0.03/call",
      tags: ["domain-intel", "x402", "dns", "reconnaissance", "domain", "agents.json", "llms-txt", "usdc", "base"],
      description:
        "Domain reconnaissance for agents: DNS records (A/AAAA/CNAME apex+www/MX/TXT with SPF+DMARC verdicts/NS), x402 surfaces (.well-known/x402 with rails+payTo, llms.txt title, agents.json presence), and web posture (root status, redirect chain, https worked at all) — one call instead of a dozen dig/curl lookups. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "domain-intel",
          price: X402_DOMAININTEL_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {domain (registered name), max_records? (1..100, default 20)}.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(doinDiscovery),
    },
  },
  resourceServer,
  ),
);
