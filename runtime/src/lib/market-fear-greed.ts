/**
 * Engine: Market Fear & Greed (SKU SB-18 — subagent-z-s450 for agent-00 "Z", 2026-12-20).
 *
 * The repetitive labor this sells: market-data fleets (Agentstools fear&greed,
 * Losbeto market intelligence, repeat market-data buyers like E-009) re-fetch the
 * crypto fear & greed index by hand every cycle — current value, classification,
 * rolling history, zone distribution, BTC dominance context. This SKU returns the
 * whole market pulse in ONE paid call, computed live from the public
 * alternative.me API at request time.
 *
 *   GET https://api.alternative.me/fng/?limit=<days+1>
 *     -> data[] newest-first of { value: "0"-"100", value_classification, timestamp }
 *
 * Computed per call:
 *   current        latest value (int 0-100) + classification
 *   history_stats  min / max / mean over the window + trend (latest-7d mean vs
 *                  window mean delta: rising | falling | flat)
 *   series         date+value points, chronological, capped at 60 (windows > 60d
 *                  are downsampled evenly, always keeping oldest + newest)
 *   streak         consecutive days in the same classification (counted back from today)
 *   zones          days per zone (Extreme Fear / Fear / Neutral / Greed / Extreme Greed)
 *   btc_dominance  Bitcoin % of market cap, best-effort context: alternative.me
 *                  global-mcap first, then coingecko global; if both are
 *                  unavailable (404 / rate-limit) the field is null with a note —
 *                  NEVER a thrown error, the FNG payload itself still pays out
 *
 * SDK-free: public HTTP APIs only, no AI gateway, no keys, no caching. Errors:
 * typed MarketFearGreedError — invalid_input -> 400, fetch_failed -> 502,
 * timeout (deadline overrun) -> 504 — all unpaid (settlement only after <400).
 *
 * Reuses the reliability-audit probe core (fetchWithTimeout / classifyError) —
 * no fork, per mission/org/sku-build-spec.md.
 */
import { fetchWithTimeout, classifyError } from "@/lib/reliability-audit";

export interface MarketFearGreedInput {
  /** History window length in days. Default 30, allowed 1..365. */
  days?: number;
}

export type MarketFearGreedStage = "invalid_input" | "fetch_failed" | "timeout";

/**
 * Typed engine error. `invalid_input` -> 400, `timeout` -> 504 (both unpaid);
 * `fetch_failed` (upstream API down / bad payload) -> 502, also unpaid.
 */
export class MarketFearGreedError extends Error {
  stage: MarketFearGreedStage;
  constructor(stage: MarketFearGreedStage, message: string) {
    super(message);
    this.name = "MarketFearGreedError";
    this.stage = stage;
  }
}

/* ---------------- constants ---------------- */

export const DEFAULT_DAYS = 30;
export const MIN_DAYS = 1;
export const MAX_DAYS = 365;
/** Per-fetch timeout (the task budget for one upstream request). */
export const FETCH_TIMEOUT_MS = 8_000;
/** Hard cap on the whole run — every fetch budget is clamped to the remaining time. */
export const TOTAL_CAP_MS = 15_000;
/** Max points returned in `series`; longer windows are downsampled evenly. */
export const SERIES_CAP = 60;

const FNG_URL = "https://api.alternative.me/fng/";
const ALT_MCAP_URL = "https://api.alternative.me/v1/global/mcap/";
const COINGECKO_GLOBAL_URL = "https://api.coingecko.com/api/v3/global";
const UA = "x402-market-fear-greed/1.0 (fear & greed index aggregator)";
const MAX_JSON_BYTES = 256 * 1024;

export const FEAR_GREED_CLASSIFICATIONS = [
  "Extreme Fear",
  "Fear",
  "Neutral",
  "Greed",
  "Extreme Greed",
] as const;
export type Classification = (typeof FEAR_GREED_CLASSIFICATIONS)[number];

/** alternative.me's published zone thresholds (0-24 / 25-44 / 45-55 / 56-75 / 76-100). */
export function zoneOf(value: number): Classification {
  if (value <= 24) return "Extreme Fear";
  if (value <= 44) return "Fear";
  if (value <= 55) return "Neutral";
  if (value <= 75) return "Greed";
  return "Extreme Greed";
}

export const MARKET_FEAR_GREED_DISCLOSURE =
  "The fear & greed index is Alternative.me's composite (volatility, momentum, social media, dominance, trends) — an indicator, not advice; history via public API.";

/* ---------------- input validation ---------------- */

function invalid(detail: string): MarketFearGreedError {
  return new MarketFearGreedError("invalid_input", detail);
}

/**
 * Validate + normalise the raw request body. Throws MarketFearGreedError("invalid_input")
 * on every shape problem. Only `days` is accepted; unknown fields are rejected so
 * buyers get a clear 400 instead of silently ignored typos.
 */
export function validateMarketFearGreedInput(raw: unknown): Required<MarketFearGreedInput> {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "days") {
      throw invalid(`unknown field "${key}" (allowed: days)`);
    }
  }
  if (body.days === undefined || body.days === null) {
    return { days: DEFAULT_DAYS };
  }
  const d = body.days;
  if (typeof d !== "number" || !Number.isInteger(d)) {
    throw invalid(`days must be an integer between ${MIN_DAYS} and ${MAX_DAYS} (default ${DEFAULT_DAYS})`);
  }
  if (d < MIN_DAYS || d > MAX_DAYS) {
    throw invalid(`days must be an integer between ${MIN_DAYS} and ${MAX_DAYS} (got ${d})`);
  }
  return { days: d };
}

/* ---------------- fetch + parse helpers ---------------- */

interface FngEntry {
  value: number;
  classification: Classification;
  timestamp: number;
}

/** Read at most MAX_JSON_BYTES; null on error/overrun/non-JSON. Never throws. */
async function readJsonCapped(res: Response): Promise<unknown | null> {
  try {
    const text = await res.text();
    if (text.length > MAX_JSON_BYTES) return null;
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Recognise the abort-with-reason Node >= 20 produces from our shared
 * fetchWithTimeout ("deadline" — a plain string), then defer to the shared
 * classifyError (dns/refused/tls/network).
 */
function classifyFetchError(e: unknown): string {
  if (e === "deadline" || (e instanceof Error && e.name === "AbortError")) return "timeout";
  return classifyError(e);
}

function normalizeClassification(raw: unknown, value: number): Classification {
  if (typeof raw === "string") {
    const hit = FEAR_GREED_CLASSIFICATIONS.find(
      (c) => c.toLowerCase() === raw.trim().toLowerCase(),
    );
    if (hit) return hit;
  }
  // API label missing/unknown — derive from the value with the published thresholds.
  return zoneOf(value);
}

async function fetchFearGreed(days: number, hardDeadline: number): Promise<FngEntry[]> {
  const budget = Math.max(1_000, Math.min(FETCH_TIMEOUT_MS, hardDeadline - Date.now()));
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `${FNG_URL}?limit=${days + 1}`,
      { method: "GET", headers: { accept: "application/json", "user-agent": UA } },
      budget,
    );
  } catch (e) {
    const cls = classifyFetchError(e);
    // Deadline overrun -> 504; an 8s per-fetch abort with budget still left means
    // the upstream is unresponsive -> fetch_failed (502). Both unpaid.
    if (cls === "timeout" && hardDeadline - Date.now() <= 0) {
      throw new MarketFearGreedError("timeout", `fear & greed fetch exceeded the ${TOTAL_CAP_MS / 1000}s cap`);
    }
    throw new MarketFearGreedError(
      "fetch_failed",
      `alternative.me fng unreachable (${cls}) — the API is down or slow from here`,
    );
  }
  if (res.status >= 500 || res.status === 429) {
    throw new MarketFearGreedError("fetch_failed", `alternative.me fng answered ${res.status}`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new MarketFearGreedError("fetch_failed", `alternative.me fng answered unexpected ${res.status}`);
  }
  const json = await readJsonCapped(res);
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new MarketFearGreedError("fetch_failed", "alternative.me fng payload has no data array");
  }
  const entries: FngEntry[] = [];
  for (const raw of data) {
    const e = raw as { value?: unknown; value_classification?: unknown; timestamp?: unknown };
    const value = typeof e.value === "number" ? e.value : Number.parseInt(String(e.value ?? ""), 10);
    const ts = typeof e.timestamp === "number" ? e.timestamp : Number.parseInt(String(e.timestamp ?? ""), 10);
    if (!Number.isInteger(value) || value < 0 || value > 100 || !Number.isFinite(ts) || ts <= 0) continue;
    entries.push({ value, classification: normalizeClassification(e.value_classification, value), timestamp: ts });
  }
  if (entries.length === 0) {
    throw new MarketFearGreedError("fetch_failed", "alternative.me fng data array has no parseable entries");
  }
  // API is documented newest-first; sort defensively (newest last) for the chronological series.
  entries.sort((a, b) => a.timestamp - b.timestamp);
  return entries;
}

/* ---------------- btc dominance (best-effort, never throws) ---------------- */

export interface BtcDominance {
  value: number;
  source: string;
  as_of: string;
}

/** Depth-limited scan for a numeric btc-dominance-ish field (mcap payload shapes vary). */
function scanForDominance(node: unknown, depth: number): number | null {
  if (depth > 3 || node === null || typeof node !== "object") return null;
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (typeof val === "number" && val >= 0 && val <= 100 && /btc|bitcoin/i.test(key) && /dom|perc|share|cap/i.test(key)) {
      return val;
    }
  }
  for (const val of Object.values(node as Record<string, unknown>)) {
    if (typeof val === "object" && val !== null) {
      const hit = scanForDominance(val, depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/**
 * BTC dominance context, best-effort: alternative.me global mcap first (may 404 —
 * skip gracefully with a note), then coingecko global (public, may rate-limit).
 * Any failure is a NOTE; both failing yields btc_dominance: null + note. Never throws.
 */
async function fetchBtcDominance(hardDeadline: number, notes: string[]): Promise<BtcDominance | null> {
  const remaining = (): number => hardDeadline - Date.now();

  // 1) alternative.me global mcap (observed 404 today — still tried first per spec).
  if (remaining() > 1_500) {
    try {
      const res = await fetchWithTimeout(
        ALT_MCAP_URL,
        { method: "GET", headers: { accept: "application/json", "user-agent": UA } },
        Math.max(1_000, Math.min(FETCH_TIMEOUT_MS, remaining())),
      );
      if (res.status >= 200 && res.status < 300) {
        const json = await readJsonCapped(res);
        const hit = json !== null ? scanForDominance(json, 0) : null;
        if (hit !== null) {
          return { value: Math.round(hit * 100) / 100, source: "alternative.me /v1/global/mcap/", as_of: new Date().toISOString() };
        }
        notes.push("alternative.me /v1/global/mcap/ answered but exposed no btc-dominance field — skipped");
      } else {
        notes.push(`alternative.me /v1/global/mcap/ answered ${res.status} — endpoint not available, skipped`);
      }
    } catch (e) {
      notes.push(`alternative.me /v1/global/mcap/ unreachable (${classifyFetchError(e)}) — skipped`);
    }
  }

  // 2) coingecko global (public, no key; may rate-limit).
  if (remaining() > 1_500) {
    try {
      const res = await fetchWithTimeout(
        COINGECKO_GLOBAL_URL,
        { method: "GET", headers: { accept: "application/json", "user-agent": UA } },
        Math.max(1_000, Math.min(FETCH_TIMEOUT_MS, remaining())),
      );
      if (res.status === 429) {
        notes.push("coingecko /api/v3/global rate-limited the public endpoint (429) — skipped");
      } else if (res.status >= 200 && res.status < 300) {
        const json = await readJsonCapped(res);
        const pct = (json as { data?: { market_cap_percentage?: Record<string, unknown> } } | null)?.data
          ?.market_cap_percentage;
        const btc = typeof pct?.btc === "number" ? pct.btc : null;
        if (btc !== null && btc >= 0 && btc <= 100) {
          return { value: Math.round(btc * 100) / 100, source: "coingecko /api/v3/global", as_of: new Date().toISOString() };
        }
        notes.push("coingecko /api/v3/global answered without a parsable btc market-cap percentage — skipped");
      } else {
        notes.push(`coingecko /api/v3/global answered ${res.status} — skipped`);
      }
    } catch (e) {
      notes.push(`coingecko /api/v3/global unreachable (${classifyFetchError(e)}) — skipped`);
    }
  } else if (notes.length === 0) {
    notes.push("btc_dominance skipped — time budget exhausted by the fear & greed fetch");
  }

  return null;
}

/* ---------------- series helpers ---------------- */

export interface FearGreedPoint {
  /** UTC date of the entry, YYYY-MM-DD. */
  date: string;
  value: number;
  classification: Classification;
}

function toPoint(e: FngEntry): FearGreedPoint {
  return {
    date: new Date(e.timestamp * 1000).toISOString().slice(0, 10),
    value: e.value,
    classification: e.classification,
  };
}

/** Evenly downsample to at most SERIES_CAP points, always keeping the oldest + newest. */
export function downsampleSeries(points: FearGreedPoint[]): FearGreedPoint[] {
  if (points.length <= SERIES_CAP) return points;
  const n = points.length;
  const out: FearGreedPoint[] = [];
  for (let k = 0; k < SERIES_CAP; k++) {
    out.push(points[Math.round((k * (n - 1)) / (SERIES_CAP - 1))]);
  }
  return out;
}

const mean1 = (xs: number[]): number => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10;

/* ---------------- main engine ---------------- */

export interface MarketFearGreedResult {
  ok: true;
  sku: "market-fear-greed";
  current: { value: number; classification: Classification };
  history_stats: {
    /** Requested window length in days (days+1 points cover today plus the window). */
    window_days: number;
    /** Data points actually inside the window (may be fewer if the API returns fewer). */
    points: number;
    min: number;
    max: number;
    mean: number;
    trend: {
      last7_mean: number;
      window_mean: number;
      delta: number;
      direction: "rising" | "falling" | "flat";
    };
  };
  series: FearGreedPoint[];
  streak: { classification: Classification; days: number };
  zones: Record<Classification, number>;
  btc_dominance: BtcDominance | null;
  /** Graceful-skip / degraded-source notes (empty when everything answered). */
  notes: string[];
  source: "alternative.me fear & greed index";
  checked_at: string;
  summary: string;
  disclosure: string;
}

export async function generateMarketFearGreed(
  input: MarketFearGreedInput,
  deadline: number,
): Promise<MarketFearGreedResult> {
  const { days } = validateMarketFearGreedInput(input);
  const hardDeadline = Math.min(deadline, Date.now() + TOTAL_CAP_MS);

  // 1) Fear & greed index + window (the paid core — failure here is a typed error).
  const entries = await fetchFearGreed(days, hardDeadline);
  const points = entries.map(toPoint);
  const values = points.map((p) => p.value);

  // 2) Current = newest entry (entries are chronological after the defensive sort).
  const current = points[points.length - 1];

  // 3) Window stats + trend: latest-7d mean vs window mean.
  const min = Math.min(...values);
  const max = Math.max(...values);
  const windowMean = mean1(values);
  const last7 = values.slice(-Math.min(7, values.length));
  const last7Mean = mean1(last7);
  const delta = Math.round((last7Mean - windowMean) * 10) / 10;
  const direction: "rising" | "falling" | "flat" = delta >= 1 ? "rising" : delta <= -1 ? "falling" : "flat";

  // 4) Streak: consecutive days in the same classification, counted back from today.
  let streakDays = 1;
  for (let i = points.length - 2; i >= 0; i--) {
    if (points[i].classification !== current.classification) break;
    streakDays++;
  }

  // 5) Zone distribution across the whole window.
  const zones = Object.fromEntries(FEAR_GREED_CLASSIFICATIONS.map((c) => [c, 0])) as Record<Classification, number>;
  for (const p of points) zones[p.classification]++;

  // 6) Series (chronological, capped at 60 — longer windows downsample evenly).
  const series = downsampleSeries(points);

  // 7) BTC dominance context, best-effort — never a thrown error.
  const notes: string[] = [];
  const dominance = await fetchBtcDominance(hardDeadline, notes);

  if (Date.now() > hardDeadline + 1_000) {
    throw new MarketFearGreedError("timeout", `market-fear-greed exceeded its ${TOTAL_CAP_MS / 1000}s cap`);
  }

  const zoneLine = FEAR_GREED_CLASSIFICATIONS.filter((c) => zones[c] > 0)
    .map((c) => `${zones[c]}d ${c}`)
    .join(", ");
  const domLine =
    dominance !== null
      ? `BTC dominance ${dominance.value}% (${dominance.source.split(" ")[0]}).`
      : notes.length > 0
        ? `BTC dominance unavailable (${notes[notes.length - 1]}).`
        : "BTC dominance unavailable.";
  const summary =
    `Fear & Greed at ${current.value} (${current.classification}) as of ${current.date}: ` +
    `${days}d window ${min}-${max} (mean ${windowMean}), last-7d mean ${last7Mean} (${direction} vs window, delta ${delta >= 0 ? "+" : ""}${delta}); ` +
    `${streakDays}-day ${current.classification} streak; zones ${zoneLine}. ${domLine}`;

  return {
    ok: true,
    sku: "market-fear-greed",
    current: { value: current.value, classification: current.classification },
    history_stats: {
      window_days: days,
      points: points.length,
      min,
      max,
      mean: windowMean,
      trend: { last7_mean: last7Mean, window_mean: windowMean, delta, direction },
    },
    series,
    streak: { classification: current.classification, days: streakDays },
    zones,
    btc_dominance: dominance,
    notes,
    source: "alternative.me fear & greed index",
    checked_at: new Date().toISOString(),
    summary,
    disclosure: MARKET_FEAR_GREED_DISCLOSURE,
  };
}
