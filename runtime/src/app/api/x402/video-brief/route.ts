/**
 * x402-protected API: Video Brief (17th SKU, s367-us — owner directive "build
 * every potential SKUs right now with top quality").
 *
 *   POST /api/x402/video-brief
 *   Content-Type: application/json
 *   Body: { "video_url": public http(s) URL of a video (required; MP4/WebM/
 *            MOV/MKV/FLV/AVI; <=30 MB for the data-URI fallback path),
 *           "focus"?: string <=200 chars (optional angle) }
 *
 * ACTIONS-LANE SKU at the $0.10 mode point (s366 analysis: video
 * understanding is the most expensive per-call perception primitive with
 * almost no x402 competition). Structured scene understanding: summary,
 * per-scene descriptions with approximate time refs, actions in order, ALL
 * on-screen text, subjects, mood, confidence.
 *
 * Honesty contract: describes only what is present; time references are
 * approximate and never invented; no real-person identification; unclear
 * segments lower confidence. Transport is disclosed (remote_url vs
 * data_uri). Model/fetch failures are 502/504, never charged.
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
import { VideoEngineError, generateVideoBrief } from "@/lib/video-brief";
import {
  clientIpFrom,
  releaseNamedSlot,
  releaseSlot,
  slidingWindow,
  tryAcquireNamedSlot,
  tryAcquireSlot,
} from "@/lib/rate-limit";

export const maxDuration = 60; /* s431: Vercel Hobby ceiling */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Mirrors X402_VIDEOBRIEF_PRICE in src/lib/x402-server.ts (same env name). */
const VIDEOBRIEF_PRICE = process.env.X402_VIDEOBRIEF_PRICE ?? "$0.10";
const RESOURCE_URL = `${X402_PUBLIC_BASE}/api/x402/video-brief`;

/** Wall-clock budget (ms). 504 on overrun — buyer not charged. */
const TOTAL_BUDGET_MS = 55_000; /* s431: capped from 240_000 — Vercel Hobby 60s function ceiling */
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
  const videoUrl = typeof body.video_url === "string" ? body.video_url.trim() : "";
  if (!/^https?:\/\/.+\..+/i.test(videoUrl) || videoUrl.length > 2048) {
    return jsonError(400, {
      error: "invalid_video_url",
      detail: "video_url must be a public http(s) URL of a video file",
    });
  }
  const focus = typeof body.focus === "string" ? body.focus.trim().slice(0, 200) : undefined;

  /* -------- 3. rate limiting (heaviest perception SKU: 1 at a time) -------- */
  const ip = clientIpFrom(request.headers);
  const perMin = slidingWindow(`vb:ip:${ip}`, 2, 60_000);
  if (!perMin.ok) {
    return jsonError(429, { error: "rate_limited", retry_after_seconds: perMin.retryAfterSeconds }, perMin.retryAfterSeconds);
  }
  const perHour = slidingWindow(`vb:iph:${ip}`, 6, 3_600_000);
  if (!perHour.ok) {
    return jsonError(429, { error: "rate_l_limited", retry_after_seconds: perHour.retryAfterSeconds }, perHour.retryAfterSeconds);
  }
  const globalHour = slidingWindow("vb:global", 8, 3_600_000);
  if (!globalHour.ok) {
    return jsonError(503, { error: "capacity", retry_after_seconds: globalHour.retryAfterSeconds }, globalHour.retryAfterSeconds);
  }
  // At most ONE video analysis at a time (long-running vision pipeline), on
  // top of the shared generation slots that protect the platform SDK quotas.
  if (!tryAcquireNamedSlot("video", 1)) {
    return jsonError(503, { error: "busy", retry_after_seconds: 60 }, 60);
  }
  if (!tryAcquireSlot(2)) {
    releaseNamedSlot("video");
    return jsonError(503, { error: "busy", retry_after_seconds: 15 }, 15);
  }

  /* -------- 4. analyze (bounded by deadline) -------- */
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    const result = await generateVideoBrief({ videoUrl, focus }, deadline);
    return NextResponse.json(result, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof VideoEngineError) {
      if (e.stage === "timeout") {
        return jsonError(504, { error: "generation_timeout", budget_seconds: TOTAL_BUDGET_MS / 1000 });
      }
      if (e.stage === "invalid_url" || e.stage === "forbidden_host") {
        return jsonError(400, { error: e.stage, detail: e.message });
      }
      return jsonError(502, { error: "upstream_failed", stage: e.stage });
    }
    return jsonError(502, { error: "internal_error" });
  } finally {
    releaseSlot();
    releaseNamedSlot("video");
  }
}

/** Bazaar discovery config (method passed via const + cast, as across the catalog). */
const vbDiscovery = {
  method: "POST",
  bodyType: "json",
  input: { video_url: "https://example.com/product-demo.mp4", focus: "key product moments" },
  inputSchema: {
    type: "object",
    properties: {
      video_url: { type: "string", format: "uri", maxLength: 2048 },
      focus: { type: "string", maxLength: 200 },
    },
    required: ["video_url"],
  },
  output: {
    example: {
      ok: true,
      video_url: "https://example.com/product-demo.mp4",
      summary: "…<=100 words: what the video shows overall…",
      scenes: [
        { time_ref: "beginning", description: "…<=40 words of what happens…" },
        { time_ref: "00:12", description: "…" },
      ],
      actions: ["…distinct actions in chronological order…"],
      text_on_screen: "ALL text visibly shown, transcribed",
      subjects: ["main subjects/objects/people (described, not named)"],
      mood: "…tone/pace/production style…",
      confidence: "medium",
      transport: "remote_url",
      generated_at: "2026-11-22T00:00:00.000Z",
      disclosure: "AI video understanding of the video at the provided URL…",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const POST = withX402(
  handler,
  {
    "/api/x402/video-brief": {
      accepts: x402Accepts(VIDEOBRIEF_PRICE),
      resource: RESOURCE_URL,
      serviceName: "Video Brief API",
      tags: ["video", "video-understanding", "scenes", "actions", "media", "perception"],
      description:
        "Use this when your agent needs to WATCH a video: pass a public video URL, get structured understanding — summary, per-scene descriptions with approximate time refs, actions in order, ALL on-screen text transcribed, subjects, mood, confidence. Content moderation, cataloging, QA, captioning — per-call USDC, no API key, no signup.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "video-brief",
          price: VIDEOBRIEF_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: POST JSON body {video_url (public http(s) video URL), focus? (<=200 chars)}. Large hosted videos are read remotely; small ones may be fetched inline (transport field discloses which). Model failures are never charged.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(vbDiscovery),
    },
  },
  resourceServer,
);
