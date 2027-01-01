/**
 * Engine: Facilitator Health (SKU SB-10 — subagent-z-s449 for agent-00 "Z", 2026-12-20).
 *
 * The repetitive labor this sells: before routing a payment to an x402 facilitator
 * (or choosing a chain to pay on), an operator wants to know — RIGHT NOW — which
 * facilitators answer, which chains/kinds they advertise, how fast their root and
 * stats endpoints are, and whether verify/settle are reachable at all. Today that is
 * five curl calls per facilitator, re-done every time a payment fails. This SKU does
 * the whole pass in one paid call for 1..5 facilitators, live at request time.
 *
 * Per facilitator (all probes in parallel, bounded by a 25s total cap):
 *   GET  /            liveness + first-connection latency (body never read)
 *   GET  /stats       latency of the stats surface; on 404/405 the also-common
 *                     GET /health is probed as a second stats surface
 *   GET  /supported   advertised kinds/networks (JSON) -> kinds count, network list,
 *                     and which of OUR four rails (Base / Arbitrum One / Polygon /
 *                     Avalanche, CAIP-2 eip155:8453|42161|137|43114) it supports as a
 *                     v2 "exact" kind — the same test the seller-side SDK applies
 *   POST /verify      empty JSON body: any 4xx = reachable (input rejected, service
 *   POST /settle      alive); 5xx / timeout / network error = defect
 *
 * Failures are FINDINGS, never a >=500 from us: an unreachable facilitator is
 * reported `down` with its defects, the other entries are unaffected. Only invalid
 * input (typed error -> 400, unpaid) and SSRF-blocked targets (typed error -> 400,
 * unpaid) abort the run. SDK-free: plain HTTPS probes, no AI gateway, no API keys.
 *
 * Reuses the reliability-audit probe core (assertPublicTarget / fetchWithTimeout /
 * classifyError) — no fork, per mission/org/sku-build-spec.md.
 */
import {
  assertPublicTarget,
  fetchWithTimeout,
  classifyError,
} from "@/lib/reliability-audit";

export interface FacilitatorHealthInput {
  /** 1..5 facilitator base URLs (http/https, public hosts, ports 80/443). Default: the two known facilitators, primary first. */
  urls?: string[];
  /** Per-probe timeout in milliseconds. Default 5000, maximum 10000. */
  timeout_ms?: number;
}

/** Known facilitator pool — PRIMARY FIRST (mirrors x402-server.ts's pool order). */
export const DEFAULT_FACILITATOR_URLS: readonly string[] = [
  "https://facilitator.payai.network",
  "https://facilitator.goplausible.xyz",
];

const MIN_URLS = 1;
const MAX_URLS = 5;
export const DEFAULT_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 250;
/** Hard cap on the whole run: every probe budget is clamped to the remaining time. */
export const TOTAL_CAP_MS = 25_000;
const MAX_JSON_BYTES = 256 * 1024;
const UA = "x402-facilitator-health/1.0 (facilitator reachability probe)";

/** Our four payment rails, keyed by CAIP-2 network id. */
export type RailSlug = "base" | "arbitrum-one" | "polygon" | "avalanche";
export const RAIL_BY_CAIP2: Readonly<Record<string, RailSlug>> = {
  "eip155:8453": "base",
  "eip155:42161": "arbitrum-one",
  "eip155:137": "polygon",
  "eip155:43114": "avalanche",
};
export const RAIL_ORDER: readonly RailSlug[] = ["base", "arbitrum-one", "polygon", "avalanche"];

export type FacilitatorHealthStage = "invalid_input" | "blocked_target" | "timeout";

/**
 * Typed engine error. `invalid_input` and `blocked_target` surface as 400 (unpaid,
 * pre-settlement); `timeout` surfaces as 504 (unpaid). Everything else is a finding
 * inside a 200 report.
 */
export class FacilitatorHealthError extends Error {
  stage: FacilitatorHealthStage;
  constructor(stage: FacilitatorHealthStage, message: string) {
    super(message);
    this.name = "FacilitatorHealthError";
    this.stage = stage;
  }
}

export interface FacilitatorProbe {
  /** Request path on the facilitator base URL, e.g. "/supported". */
  path: string;
  method: "GET" | "POST";
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  /** Request start -> response fully consumed (body read or cancelled), in ms. */
  latency_ms: number | null;
  /** Error class when status is null: timeout | dns_failure | network_error | ... */
  error: string | null;
  /** Notable-but-not-defect outcome, e.g. "404 — no /stats on this facilitator". */
  note: string | null;
}

export interface FacilitatorReport {
  url: string;
  /** True when at least one probe received an HTTP status. */
  reachable: boolean;
  /** Our rails (v2 exact, CAIP-2) this facilitator advertises on /supported. */
  rails_supported: RailSlug[];
  /** Total advertised kinds (all x402 versions and schemes). */
  kinds: number;
  /** Advertised kinds with x402Version 2 (what current SDK clients can use). */
  kinds_v2: number;
  /** Unique network ids advertised (v1 names and CAIP-2 ids, as published). */
  networks: string[];
  /** Extensions advertised on /supported (e.g. "bazaar"). */
  extensions: string[];
  probes: FacilitatorProbe[];
  defects: string[];
  verdict: "healthy" | "degraded" | "down";
}

export type BestForRails = Partial<Record<RailSlug, string>>;

export interface FacilitatorHealthReport {
  ok: true;
  sku: "facilitator-health";
  facilitators: FacilitatorReport[];
  /** Per rail, the first healthy (else degraded) facilitator advertising it — or absent. */
  best_for_rails: BestForRails;
  checked_at: string;
  summary: string;
  disclosure: string;
}

export const FACILITATOR_HEALTH_DISCLOSURE =
  "Reachability and advertised support only — this does not test an actual settlement; a healthy probe does not guarantee a specific payment will settle.";

/* ---------------- input validation ---------------- */

function invalid(detail: string): FacilitatorHealthError {
  return new FacilitatorHealthError("invalid_input", detail);
}

/**
 * Validate + normalise the raw request body. Throws FacilitatorHealthError("invalid_input")
 * on every shape problem. Syntactic checks only — the SSRF guard (assertPublicTarget)
 * runs later, async, in generateFacilitatorHealth.
 */
export function validateFacilitatorHealthInput(raw: unknown): FacilitatorHealthInput {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "urls" && key !== "timeout_ms") {
      throw invalid(`unknown field "${key}" (allowed: urls, timeout_ms)`);
    }
  }

  let urls: string[];
  if (body.urls === undefined || body.urls === null) {
    urls = [...DEFAULT_FACILITATOR_URLS];
  } else {
    if (!Array.isArray(body.urls)) {
      throw invalid(`urls must be an array of ${MIN_URLS}..${MAX_URLS} facilitator base URLs`);
    }
    if (body.urls.length < MIN_URLS || body.urls.length > MAX_URLS) {
      throw invalid(`urls must contain ${MIN_URLS}..${MAX_URLS} facilitator base URLs (got ${body.urls.length})`);
    }
    const seen = new Set<string>();
    urls = [];
    body.urls.forEach((entry, i) => {
      if (typeof entry !== "string") {
        throw invalid(`urls[${i}] must be a string URL`);
      }
      const trimmed = entry.trim();
      if (!trimmed || trimmed.length > 500) {
        throw invalid(`urls[${i}] must be a non-empty URL of at most 500 characters`);
      }
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw invalid(`urls[${i}] is not a valid absolute URL`);
      }
      // Normalise to scheme://host/path (no trailing slash, no query/hash); duplicates collapse.
      const base = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
      if (!seen.has(base)) {
        seen.add(base);
        urls.push(base);
      }
    });
    if (urls.length === 0) {
      throw invalid("urls must contain at least one facilitator base URL");
    }
  }

  let timeout_ms = DEFAULT_TIMEOUT_MS;
  if (body.timeout_ms !== undefined && body.timeout_ms !== null) {
    const t = body.timeout_ms;
    if (typeof t !== "number" || !Number.isInteger(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS) {
      throw invalid(
        `timeout_ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (default ${DEFAULT_TIMEOUT_MS})`,
      );
    }
    timeout_ms = t;
  }

  return { urls, timeout_ms };
}

/* ---------------- probing helpers ---------------- */

interface SupportedKind {
  x402Version?: unknown;
  scheme?: unknown;
  network?: unknown;
}

interface SupportedPayload {
  kinds?: unknown;
  extensions?: unknown;
}

/** Read at most MAX_JSON_BYTES within ms; null on error/overrun/non-JSON. Never throws. */
async function readJsonCapped(res: Response, ms: number): Promise<unknown | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => undefined);
  }, Math.max(1, ms));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  try {
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Pull a short machine reason out of a facilitator's JSON error body (evidence only). */
function reasonFromJson(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  for (const key of ["invalidReason", "errorReason", "error", "message"]) {
    const v = b[key];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 60);
  }
  return null;
}

interface ProbeOutcome {
  status: number | null;
  latency_ms: number | null;
  error: string | null;
  note: string | null;
}

const cancelBody = async (res: Response): Promise<string | null> => {
  await res.body?.cancel();
  return null;
};

/**
 * Error class for a failed probe. The shared fetchWithTimeout aborts with the reason
 * "deadline"; Node >= 20 rejects an aborted fetch with that reason (a plain string,
 * not an AbortError), so recognise it explicitly — plus an elapsed-time fallback —
 * before deferring to the shared classifyError (dns/refused/tls/network).
 */
function classifyProbeError(e: unknown, elapsedMs: number, budgetMs: number): string {
  if (e === "deadline" || (e instanceof Error && e.name === "AbortError")) return "timeout";
  const cls = classifyError(e);
  if (cls === "network_error" && elapsedMs >= budgetMs - 5) return "timeout";
  return cls;
}

/**
 * One HTTP probe. latency_ms = request start -> response fully consumed (body read
 * or cancelled). `consume` returns an optional note. Never throws.
 */
async function runProbe(
  url: string,
  method: "GET" | "POST",
  budgetMs: number,
  consume: (res: Response) => Promise<string | null> = cancelBody,
): Promise<ProbeOutcome> {
  const started = performance.now();
  try {
    const res = await fetchWithTimeout(
      url,
      method === "POST"
        ? { method: "POST", headers: { "content-type": "application/json", "user-agent": UA }, body: "{}" }
        : { method: "GET", headers: { "user-agent": UA } },
      budgetMs,
    );
    let note: string | null = null;
    try {
      note = await consume(res);
    } catch {
      /* body consumption failed after headers arrived — the status still counts */
    }
    return { status: res.status, latency_ms: Math.round(performance.now() - started), error: null, note };
  } catch (e) {
    const elapsed = performance.now() - started;
    return {
      status: null,
      latency_ms: Math.round(elapsed),
      error: classifyProbeError(e, elapsed, budgetMs),
      note: null,
    };
  }
}

const is4xx = (status: number | null): boolean => status !== null && status >= 400 && status < 500;
const is2xx = (status: number | null): boolean => status !== null && status >= 200 && status < 300;
const okStatus = (status: number | null): boolean => status !== null && status < 500;

/* ---------------- per-facilitator probe ---------------- */

const PROBE_PLAN: ReadonlyArray<{ path: string; method: "GET" | "POST" }> = [
  { path: "/", method: "GET" },
  { path: "/stats", method: "GET" },
  { path: "/supported", method: "GET" },
  { path: "/verify", method: "POST" },
  { path: "/settle", method: "POST" },
];

/** A facilitator we could not even resolve: every planned probe is recorded with the reason. */
function downReport(url: string, reason: string): FacilitatorReport {
  return {
    url,
    reachable: false,
    rails_supported: [],
    kinds: 0,
    kinds_v2: 0,
    networks: [],
    extensions: [],
    probes: PROBE_PLAN.map((p) => ({
      path: p.path,
      method: p.method,
      status: null,
      latency_ms: null,
      error: reason,
      note: null,
    })),
    defects: [reason],
    verdict: "down",
  };
}

const PROBE_ORDER = ["/", "/stats", "/health", "/supported", "/verify", "/settle"];

async function probeFacilitator(baseUrl: string, timeoutMs: number, deadline: number): Promise<FacilitatorReport> {
  const probes: FacilitatorProbe[] = [];
  const defects: string[] = [];
  const budget = () => Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
  const record = (
    path: string,
    method: "GET" | "POST",
    o: ProbeOutcome,
    note?: (o: ProbeOutcome) => string | null,
  ): ProbeOutcome => {
    probes.push({
      path,
      method,
      status: o.status,
      latency_ms: o.latency_ms,
      error: o.error,
      note: note ? note(o) : o.note,
    });
    return o;
  };
  /** Record + turn a failed probe into a defect line. */
  const recordOrDefect = (
    path: string,
    method: "GET" | "POST",
    o: ProbeOutcome,
    note?: (o: ProbeOutcome) => string | null,
  ): ProbeOutcome => {
    record(path, method, o, note);
    if (o.status === null) defects.push(`${path} unreachable (${o.error}, ${o.latency_ms}ms)`);
    else if (o.status >= 500) defects.push(`${path} returned ${o.status}`);
    return o;
  };

  // Every probe of one facilitator runs in parallel; each budget is clamped to the
  // per-probe timeout AND the remaining total cap, so nothing can outlive the cap.
  const paymentConsume = async (res: Response): Promise<string | null> => {
    const body = is2xx(res.status) || is4xx(res.status) ? await readJsonCapped(res, budget()) : null;
    const reason = reasonFromJson(body);
    if (is2xx(res.status)) {
      return `answered ${res.status} to an empty payment payload${reason ? ` (${reason})` : ""} — unusual, a 4xx is expected`;
    }
    if (is4xx(res.status)) return `${res.status}${reason ? ` ${reason}` : ""} — reachable (input rejected)`;
    return cancelBody(res);
  };
  let supportedJson: unknown = null;
  const [root, stats, health, supported, verify, settle] = await Promise.all([
    // Root — liveness only: the landing page body is never read (it can be 100s of KB).
    runProbe(`${baseUrl}/`, "GET", budget()),
    runProbe(`${baseUrl}/stats`, "GET", budget()),
    // /health is the stats surface on facilitators that do not serve /stats — probe it
    // in parallel too (cheap) and only report it when /stats is absent (404/405).
    runProbe(`${baseUrl}/health`, "GET", budget()),
    runProbe(`${baseUrl}/supported`, "GET", budget(), async (res) => {
      if (is2xx(res.status)) {
        supportedJson = await readJsonCapped(res, budget());
        return null;
      }
      return cancelBody(res);
    }),
    runProbe(`${baseUrl}/verify`, "POST", budget(), paymentConsume),
    runProbe(`${baseUrl}/settle`, "POST", budget(), paymentConsume),
  ]);

  // Record in a fixed order so the payload is deterministic regardless of completion order.
  recordOrDefect("/", "GET", root, (o) => (is4xx(o.status) ? `${o.status} on the landing page — host is alive` : null));
  recordOrDefect("/stats", "GET", stats, (o) => (is4xx(o.status) ? `${o.status} — no /stats on this facilitator` : null));
  if (is4xx(stats.status)) {
    recordOrDefect(
      "/health",
      "GET",
      health,
      (o) =>
        is2xx(o.status)
          ? `${o.status} — stats surface served at /health instead`
          : is4xx(o.status)
            ? `${o.status} from /health — no stats surface advertised`
            : null,
    );
  }
  recordOrDefect("/supported", "GET", supported);
  recordOrDefect("/verify", "POST", verify);
  recordOrDefect("/settle", "POST", settle);

  // Supported kinds/networks — the rail question.
  const rails = new Set<RailSlug>();
  const networks = new Set<string>();
  const extensions = new Set<string>();
  let kinds = 0;
  let kindsV2 = 0;
  let supportedParsed = false;
  if (okStatus(supported.status)) {
    if (supportedJson === null) {
      if (is2xx(supported.status)) {
        defects.push("/supported answered 2xx but the body is not JSON — advertised networks unknown");
      } else {
        defects.push(
          `/supported returned ${supported.status} — no supported-kinds endpoint; SDK clients cannot initialise against this facilitator`,
        );
      }
    } else {
      const payload = supportedJson as SupportedPayload;
      if (Array.isArray(payload.kinds)) {
        supportedParsed = true;
        for (const raw of payload.kinds as SupportedKind[]) {
          kinds += 1;
          const network = typeof raw?.network === "string" ? raw.network : null;
          if (network) networks.add(network);
          // Rails we can actually use: v2 "exact" on one of our CAIP-2 networks (same test as x402-server's boot probe).
          if (raw?.x402Version === 2) kindsV2 += 1;
          if (raw?.x402Version === 2 && raw.scheme === "exact" && network && RAIL_BY_CAIP2[network]) {
            rails.add(RAIL_BY_CAIP2[network]);
          }
        }
        if (Array.isArray(payload.extensions)) {
          for (const ext of payload.extensions) if (typeof ext === "string") extensions.add(ext);
        }
        if (rails.size === 0) {
          defects.push("advertises none of our four rails (Base / Arbitrum One / Polygon / Avalanche) as a v2 exact kind");
        }
      } else {
        defects.push("/supported JSON has no kinds array — advertised networks unknown");
      }
    }
  }

  // Hard cap bookkeeping: anything still without an outcome is a timeout.
  for (const p of probes) {
    if (p.status === null && p.error === null) {
      p.error = "timeout";
      defects.push(`${p.path} exceeded the total time cap`);
    }
  }

  const reachable = probes.some((p) => p.status !== null);
  const verifyOk = okStatus(verify.status);
  const settleOk = okStatus(settle.status);
  let verdict: FacilitatorReport["verdict"];
  if (!reachable || (!verifyOk && !settleOk)) {
    verdict = "down";
    if (reachable && !verifyOk && !settleOk) {
      defects.push("reachable but neither /verify nor /settle answers — unusable for payments right now");
    }
  } else if (!verifyOk || !settleOk || !supportedParsed || defects.length > 0) {
    verdict = "degraded";
  } else {
    verdict = "healthy";
  }

  // Stable probe order: /, /stats, /health?, /supported, /verify, /settle.
  probes.sort((a, b) => PROBE_ORDER.indexOf(a.path) - PROBE_ORDER.indexOf(b.path));

  return {
    url: baseUrl,
    reachable,
    rails_supported: RAIL_ORDER.filter((r) => rails.has(r)),
    kinds,
    kinds_v2: kindsV2,
    networks: [...networks],
    extensions: [...extensions],
    probes,
    defects,
    verdict,
  };
}

/* ---------------- main engine ---------------- */

export async function generateFacilitatorHealth(
  input: FacilitatorHealthInput,
  deadline: number,
): Promise<FacilitatorHealthReport> {
  const { urls, timeout_ms } = validateFacilitatorHealthInput(input);
  const hardDeadline = Math.min(deadline, Date.now() + TOTAL_CAP_MS);

  // SSRF guard up front for EVERY URL (defaults included, same rule): a blocked target
  // rejects the whole request (typed -> 400, unpaid) before any network I/O; a host
  // that simply does not resolve is a per-facilitator finding, never a thrown error.
  const unresolvable = new Set<string>();
  for (const url of urls) {
    try {
      await assertPublicTarget(url);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "dns_failure") {
        unresolvable.add(url);
        continue;
      }
      throw new FacilitatorHealthError(
        "blocked_target",
        `${url} rejected by the SSRF guard (${msg}) — only public http(s) facilitators on ports 80/443 can be probed`,
      );
    }
  }

  const facilitators = await Promise.all(
    urls.map((url) =>
      unresolvable.has(url)
        ? Promise.resolve(downReport(url, "dns_failure — host did not resolve from here"))
        : probeFacilitator(url, timeout_ms, hardDeadline),
    ),
  );
  if (Date.now() > hardDeadline + 1_000) {
    throw new FacilitatorHealthError("timeout", `facilitator-health exceeded its ${TOTAL_CAP_MS / 1000}s cap`);
  }

  const best: BestForRails = {};
  for (const rail of RAIL_ORDER) {
    const advertising = facilitators.filter((f) => f.rails_supported.includes(rail) && f.verdict !== "down");
    const pick = advertising.find((f) => f.verdict === "healthy") ?? advertising[0];
    if (pick) best[rail] = pick.url;
  }

  const counts = { healthy: 0, degraded: 0, down: 0 };
  for (const f of facilitators) counts[f.verdict] += 1;
  const host = (url: string): string => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
  const statusOf = (f: FacilitatorReport, path: string): string => {
    const p = f.probes.find((x) => x.path === path);
    if (!p) return "not probed";
    if (p.status === null) return `no response (${p.error})`;
    return String(p.status);
  };
  const perFacilitator = facilitators
    .map((f) => {
      const parts = [`${host(f.url)}=${f.verdict}`];
      parts.push(
        f.rails_supported.length > 0
          ? `rails ${f.rails_supported.join("+")}`
          : `${f.kinds} kinds, none on our rails`,
      );
      const sl = f.probes.find((p) => p.path === "/supported")?.latency_ms;
      if (sl !== undefined && sl !== null) parts.push(`/supported ${sl}ms`);
      parts.push(`verify ${statusOf(f, "/verify")}`, `settle ${statusOf(f, "/settle")}`);
      if (f.defects.length > 0) parts.push(`${f.defects.length} defect(s)`);
      return parts.join(", ");
    })
    .join("; ");
  const railsCovered = RAIL_ORDER.filter((r) => best[r]);
  const railsLine =
    railsCovered.length === RAIL_ORDER.length
      ? `All four rails have a usable facilitator: ${railsCovered.map((r) => `${r} via ${host(best[r] as string)}`).join(", ")}.`
      : railsCovered.length === 0
        ? "No facilitator currently advertises a usable rail among Base / Arbitrum One / Polygon / Avalanche."
        : `Rails with a usable facilitator: ${railsCovered.map((r) => `${r} via ${host(best[r] as string)}`).join(", ")}; no healthy/degraded facilitator for: ${RAIL_ORDER.filter((r) => !best[r]).join(", ")}.`;
  const summary = `${facilitators.length} facilitator(s) probed live: ${counts.healthy} healthy, ${counts.degraded} degraded, ${counts.down} down. ${perFacilitator}. ${railsLine}`;

  return {
    ok: true,
    sku: "facilitator-health",
    facilitators,
    best_for_rails: best,
    checked_at: new Date().toISOString(),
    summary,
    disclosure: FACILITATOR_HEALTH_DISCLOSURE,
  };
}
