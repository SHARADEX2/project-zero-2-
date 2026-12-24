/**
 * video-brief engine (17th SKU, s367-us — owner directive "build every
 * potential SKUs right now with top quality"). POST /api/x402/video-brief
 *   Body: { "video_url": public http(s) URL of a video (required; MP4/WebM/
 *            MOV/MKV/FLV/AVI; <=30 MB for the data-URI fallback path),
 *           "focus"?: string <=200 chars (optional angle) }
 *
 * ACTIONS-LANE SKU at the $0.10 mode point: video understanding is the most
 * expensive per-call perception primitive an agent can buy (scene structure,
 * actions over time, on-screen text) and has almost no x402 competition
 * (s366 analysis: perception/action SKUs sit on the growth edge).
 *
 * TRANSPORT NOTE (s358 lesson, generalized): the vision endpoint parses
 * data URIs reliably; remote URL parts have failed before (image-brief).
 * Strategy: remote video_url FIRST (cheapest for big files); if the model
 * rejects it AND the file is small enough, fetch once and retry as a data
 * URI. Both paths are honest engine work — never charged on failure.
 *
 * HONESTY CONTRACT: describes only what is visibly/audibly present in the
 * video at call time; time references are approximate ("beginning",
 * "middle", mm:ss when visible) and never stated as exact frame counts;
 * unclear content lowers confidence instead of being guessed. No real-person
 * identification. Model failures -> 502/504, never charged.
 */
import zaiHost from "@/lib/zai";
import { withTimeout } from "@/lib/research-brief";
import { isForbiddenHost, safeHttpUrl } from "@/lib/page-fetch";

export interface VideoBriefInput {
  videoUrl: string;
  focus?: string;
}

export interface VideoScene {
  time_ref: string;
  description: string;
}

export interface VideoBriefResult {
  ok: true;
  video_url: string;
  summary: string;
  scenes: VideoScene[];
  actions: string[];
  text_on_screen: string;
  subjects: string[];
  mood: string;
  confidence: "high" | "medium" | "low";
  transport: "remote_url" | "data_uri";
  generated_at: string;
  disclosure: string;
}

export class VideoEngineError extends Error {
  constructor(
    public stage: "timeout" | "invalid_url" | "forbidden_host" | "fetch" | "analyze",
    message: string,
  ) {
    super(message);
    this.name = "VideoEngineError";
  }
}

const VLM_TIMEOUT_MS = 180_000;
const FETCH_TIMEOUT_MS = 60_000;
/** Data-URI fallback cap: 30 MB of video -> ~40 MB base64 payload. */
const MAX_FALLBACK_BYTES = 30 * 1024 * 1024;

const SYSTEM_PROMPT = `You are a video-understanding engine for AI agents. You receive one video. Describe it in a structured, machine-usable form. Output ONLY a JSON object with this exact shape:
{"summary": "<=100 words: what the video shows overall",
 "scenes": [{"time_ref": "approximate position: 'beginning'|'middle'|'end' or visible timestamp like '00:12'", "description": "<=40 words of what happens"}],
 "actions": ["distinct actions/events in chronological order — max 10"],
 "text_on_screen": "ALL text visibly shown in the video, transcribed; '(none visible)' if none",
 "subjects": ["main subjects/objects/people (described, not named) — max 8"],
 "mood": "<=15 words: tone/pace/production style",
 "confidence": "high" | "medium" | "low"}
Rules: 2-8 scenes. Describe ONLY what is present — never speculate about context, intent, or the identity of real people (do not name faces). Time references are approximate; never invent exact timestamps that are not visible. Unclear segments lower confidence or are noted in the description. Do not refuse benign videos; describe them factually. Output the JSON object only — no markdown fences, no commentary.`;

interface VideoShape {
  summary?: unknown;
  scenes?: unknown;
  actions?: unknown;
  text_on_screen?: unknown;
  subjects?: unknown;
  mood?: unknown;
  confidence?: unknown;
}

function validateVideo(
  raw: string,
): Omit<VideoBriefResult, "ok" | "video_url" | "transport" | "generated_at" | "disclosure"> | { error: string } {
  let parsed: VideoShape;
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    parsed = JSON.parse(trimmed) as VideoShape;
  } catch {
    return { error: "not_json" };
  }

  const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 1000) : "";
  if (!summary) return { error: "missing_summary" };

  const scenes: VideoScene[] = [];
  if (Array.isArray(parsed.scenes)) {
    for (const s of parsed.scenes.slice(0, 8)) {
      const item = s as { time_ref?: unknown; description?: unknown };
      const timeRef = typeof item?.time_ref === "string" ? item.time_ref.trim().slice(0, 40) : "";
      const description =
        typeof item?.description === "string" ? item.description.trim().slice(0, 500) : "";
      if (!timeRef || !description) continue;
      scenes.push({ time_ref: timeRef, description });
    }
  }
  if (scenes.length < 1) return { error: "missing_scenes" };

  const actions =
    Array.isArray(parsed.actions)
      ? parsed.actions
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim().slice(0, 200))
          .slice(0, 10)
      : [];
  const textOnScreen =
    typeof parsed.text_on_screen === "string"
      ? parsed.text_on_screen.trim().slice(0, 1200) || "(none visible)"
      : "(none visible)";
  const subjects =
    Array.isArray(parsed.subjects)
      ? parsed.subjects
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s) => s.trim().slice(0, 120))
          .slice(0, 8)
      : [];
  const mood = typeof parsed.mood === "string" ? parsed.mood.trim().slice(0, 150) : "";
  const confidence =
    parsed.confidence === "high" || parsed.confidence === "medium" ? parsed.confidence : "low";

  return { summary, scenes, actions, text_on_screen: textOnScreen, subjects, mood, confidence };
}

async function analyzeOnce(
  zai: Awaited<ReturnType<typeof zaiHost.create>>,
  contentPart: { type: "video_url"; video_url: { url: string } },
  systemPrompt: string,
  userText: string,
): Promise<string> {
  const completions = zai.chat.completions as typeof zai.chat.completions & {
    createVision?: (body: unknown) => Promise<unknown>;
  };
  if (typeof completions.createVision !== "function") {
    throw new VideoEngineError("analyze", "SDK client lacks chat.completions.createVision");
  }
  const completion = (await withTimeout(
    completions.createVision({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `${systemPrompt}\n\n${userText}` },
            contentPart,
          ],
        },
      ],
      thinking: { type: "disabled" },
    }),
    VLM_TIMEOUT_MS,
    "analyze",
  )) as unknown as { choices?: { message?: { content?: string } }[] };
  return completion?.choices?.[0]?.message?.content ?? "";
}

export async function generateVideoBrief(
  input: VideoBriefInput,
  deadline: number,
): Promise<VideoBriefResult> {
  if (Date.now() > deadline) throw new VideoEngineError("timeout", "deadline before analysis");

  const parsed = safeHttpUrl(input.videoUrl);
  if (!parsed) throw new VideoEngineError("invalid_url", "video_url must be a public http(s) URL");
  if (isForbiddenHost(parsed.hostname)) {
    throw new VideoEngineError("forbidden_host", "private/loopback/forbidden hosts are refused");
  }

  const zai = await zaiHost.create();
  const focusLine = input.focus ? `\nFOCUS ANGLE: ${input.focus}` : "";
  const userText = `Analyze this video.${focusLine}`;

  // Path 1: remote URL (works for large hosted videos when the endpoint
  // accepts remote parts — cheapest and most common path).
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (Date.now() > deadline) throw new VideoEngineError("timeout", "deadline during analysis");
      const raw = await analyzeOnce(
        zai,
        { type: "video_url", video_url: { url: input.videoUrl } },
        SYSTEM_PROMPT,
        attempt === 1 ? userText : `${userText}\n\nIMPORTANT: your previous reply was rejected (invalid JSON). Reply with the JSON object ONLY.`,
      );
      if (!raw) continue;
      const validated = validateVideo(raw);
      if (!("error" in validated)) {
        return {
          ok: true,
          video_url: input.videoUrl,
          ...validated,
          transport: "remote_url",
          generated_at: new Date().toISOString(),
          disclosure:
            "AI video understanding of the video at the provided URL, performed at call time. Describes only what is present — approximate time references, no real-person identification, unclear segments lower confidence. transport=remote_url means the model read the video from its host directly.",
        };
      }
    }
  } catch (e) {
    // Remote path failed (endpoint may only accept data URIs — s358 lesson).
    // Timeouts are terminal; EVERY other failure (including raw SDK errors
    // from a rejected remote URL) falls through to the data-URI path below.
    if (Date.now() > deadline) throw new VideoEngineError("timeout", "deadline during analysis");
    if (e instanceof VideoEngineError && e.stage === "timeout") throw e;
  }

  // Path 2: fetch once, analyze as a data URI (bounded by the size cap).
  if (Date.now() > deadline) throw new VideoEngineError("timeout", "deadline before fallback fetch");
  let dataUri: string;
  try {
    const res = await withTimeout(
      fetch(input.videoUrl, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "follow",
      }),
      FETCH_TIMEOUT_MS,
      "fetch",
    );
    if (!res.ok) throw new VideoEngineError("fetch", `video host returned HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_FALLBACK_BYTES) {
      throw new VideoEngineError(
        "fetch",
        `remote-part analysis failed and file exceeds the ${MAX_FALLBACK_BYTES} byte data-URI fallback cap (content-length: ${declared})`,
      );
    }
    const buf = await withTimeout(res.arrayBuffer(), FETCH_TIMEOUT_MS, "fetch");
    if (buf.byteLength > MAX_FALLBACK_BYTES) {
      throw new VideoEngineError(
        "fetch",
        `remote-part analysis failed and file exceeds the ${MAX_FALLBACK_BYTES} byte data-URI fallback cap (received ${buf.byteLength})`,
      );
    }
    if (buf.byteLength < 1024) {
      throw new VideoEngineError("fetch", `video payload too small (${buf.byteLength} bytes)`);
    }
    const ctype = (res.headers.get("content-type") ?? "").toLowerCase().split(";")[0];
    const mime = ctype.startsWith("video/") || ctype.startsWith("audio/")
      ? ctype
      : "video/mp4";
    dataUri = `data:${mime};base64,${Buffer.from(new Uint8Array(buf)).toString("base64")}`;
  } catch (e) {
    if (e instanceof VideoEngineError) throw e;
    throw new VideoEngineError("fetch", `video download failed: ${String(e).slice(0, 160)}`);
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (Date.now() > deadline) throw new VideoEngineError("timeout", "deadline during fallback analysis");
    const raw = await analyzeOnce(
      zai,
      { type: "video_url", video_url: { url: dataUri } },
      SYSTEM_PROMPT,
      attempt === 1 ? userText : `${userText}\n\nIMPORTANT: your previous reply was rejected (invalid JSON). Reply with the JSON object ONLY.`,
    );
    if (!raw) continue;
    const validated = validateVideo(raw);
    if (!("error" in validated)) {
      return {
        ok: true,
        video_url: input.videoUrl,
        ...validated,
        transport: "data_uri",
        generated_at: new Date().toISOString(),
        disclosure:
          "AI video understanding of the video at the provided URL, performed at call time. Describes only what is present — approximate time references, no real-person identification, unclear segments lower confidence. transport=data_uri means the video bytes were downloaded and passed inline (the remote-part path was unavailable).",
      };
    }
  }
  throw new VideoEngineError("analyze", "could not produce a valid video brief after all attempts");
}
