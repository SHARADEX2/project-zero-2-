/**
 * x402-protected API: Data Extract (6th SKU, s352-user-session — owner directive
 * "increase to 10 from 4").
 *
 *   POST /api/x402/data-extract
 *   Content-Type: application/json
 *   Body: { "url": http(s) URL (required; private/loopback hosts refused),
 *           "fields": [{ "name": string 1..60, "description"?: string <=160 }] 1..6 (required) }
 *
 * Reads ONE live page and extracts the buyer's requested fields with
 * verbatim-verified evidence quotes; ungrounded fields return null (not found)
 * instead of a guess. Priced $0.04. Settlement happens ONLY after this handler
 * returns <400 — invalid input, rate limits, upstream failures and timeouts
 * are never charged.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PUBLIC_BASE,
  resourceServer,
  X402_TRACK_RECORD,
  x402Accepts,
} from "@/lib/x402-server";
import { ExtractEngineError, generateDataExtract, type ExtractFieldSpec } from "@/lib/data-extract";
import { safeHttpUrl } from "@/lib/page-fetch";
import { clientIpFrom, releaseSlot, slidingWindow, tryAcquireSlot } from "@/lib/rate-limit";
import { countedX402 } from "@/lib/challenge-metrics";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DATAEXTRACT_PRICE = process.env.X402_DATAEXTRACT_PRICE ?? "$0.04";
const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/data-extract`;

const TOTAL_BUDGET_MS = 55_000; /* s431: capped from 60_000 — Vercel Hobby 60s function ceiling */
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

  const urlRaw = typeof body.url === "string" ? body.url.trim() : "";
  const parsedUrl = safeHttpUrl(urlRaw);
  if (!parsedUrl) {
    return jsonError(400, {
      error: "invalid_url",
      detail: "url must be a public http(s) URL (private/loopback hosts refused)",
    });
  }

  const fieldsRaw = body.fields;
  if (!Array.isArray(fieldsRaw) || fieldsRaw.length < 1 || fieldsRaw.length > 6) {
    return jsonError(400, { error: "invalid_fields", detail: "fields: array of 1..6 items" });
  }
  const fields: ExtractFieldSpec[] = [];
  const seen = new Set<string>();
  for (const f of fieldsRaw) {
    const obj = f as { name?: unknown; description?: unknown };
    const name = typeof obj?.name === "string" ? obj.name.trim().slice(0, 60) : "";
    if (!name || seen.has(name.toLowerCase())) {
      return jsonError(400, { error: "invalid_fields", detail: "each field needs a unique non-empty name (1..60 chars)" });
    }
    seen.add(name.toLowerCase());
    const description =
      typeof obj?.description === "string" ? obj.description.trim().slice(0, 160) : "";
    fields.push({ name, description });
  }

  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`de:ip:${ip}`, 10, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`de:iph:${ip}`, 30, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("de:global", 60, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  if (!tryAcquireSlot(2)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const result = await generateDataExtract({ url: parsedUrl.toString(), fields }, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof ExtractEngineError || e instanceof Error) {
      const stage = (e as { stage?: string }).stage;
      if (stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      return jsonError(502, { error: "upstream_failed", stage: stage ?? "unknown" });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
  }
}

const deDiscovery = {
  method: "POST",
  bodyType: "json",
  input: {
    url: "https://www.x402.org/",
    fields: [
      { name: "protocol_version", description: "the x402 protocol version the page describes" },
      { name: "payment_scheme", description: "the payment scheme name (e.g. exact)" },
    ],
  },
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", format: "uri" },
      fields: {
        type: "array",
        minItems: 1,
        maxItems: 6,
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 60 },
            description: { type: "string", maxLength: 160 },
          },
          required: ["name"],
        },
      },
    },
    required: ["url", "fields"],
  },
  output: {
    example: {
      ok: true,
      url: "https://www.x402.org/",
      title: "x402",
      fields: [
        {
          name: "protocol_version",
          value: "v2",
          evidence_quote: "…verbatim quote from the page containing the value…",
          confidence: "high",
          note: "stated in the hero section",
        },
        { name: "payment_scheme", value: null, evidence_quote: null, confidence: "none", note: "not found in page text" },
      ],
      not_found_count: 1,
      generated_at: "2026-11-10T00:00:00.000Z",
      disclosure: "AI structured extraction; every value carries a server-verified verbatim evidence quote.",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = countedX402(
  "data-extract",
  withX402(
  handler,
  {
    "/api/x402/data-extract": {
      accepts: x402Accepts(DATAEXTRACT_PRICE),
      resource: RESOURCE_URL,
      serviceName: "Structured data extraction from any live page — named fields with verified evidence quotes",
      tags: ["data-extract", "extraction", "structured-data", "json", "scraping", "evidence", "fields"],
      description:
        "Use this when your agent needs SPECIFIC fields from a page, not a summary: pass up to 6 field names/descriptions, get JSON values back — each with a verbatim evidence quote verified server-side, or an honest null when the page does not contain it. No API key, no signup — x402 per-call payment only. For a whole-page digest use URL Digest on the same origin.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "data-extract",
          price: DATAEXTRACT_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {url (public http(s) URL), fields: [{name, description?}] (1-6 items)}.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(deDiscovery),
    },
  },
  resourceServer,
  ),
);
