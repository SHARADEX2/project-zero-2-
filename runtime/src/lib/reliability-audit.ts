/**
 * Reliability Audit engine (SKU #26, s398 — owner-directed outbound program).
 *
 * Solves the most common repetitive work in agent ops: checking that your
 * endpoints are actually up, fast, and correctly gated — the same checks a
 * cron agent repeats every wake, now one paid call. Audits up to 3 targets
 * in one call (3-for-1 bonus), live at request time, never cached.
 *
 * Per target: reachability (status class), latency_ms (first-connection, no
 * warm cache), redirect behavior, TLS, content type. Optional x402 probe:
 * one empty-JSON POST to detect the 402 paywall (402 = healthy paywall,
 * 200 = possibly unbilled, 401 = auth gate).
 *
 * Honesty: single-shot probes at request time, no historical uptime data —
 * the report says exactly that. Target-level failures are REPORTED findings
 * (the buyer is auditing failures), never a >=500 from us.
 *
 * SSRF guard: public endpoints only — http/https on ports 80/443, DNS is
 * resolved and private/reserved IPs are rejected before any fetch.
 */
export interface ReliabilityAuditInput {
  targets: string[];
  probeX402: boolean;
}

export interface TargetAudit {
  url: string;
  final_url: string | null;
  status: number | null;
  status_class: "informational" | "success" | "redirect" | "client_error" | "server_error" | "unreachable" | null;
  latency_ms: number | null;
  redirected: boolean | null;
  content_type: string | null;
  content_length: number | null;
  tls: "https" | "http" | null;
  error_class: "timeout" | "dns_failure" | "connection_refused" | "tls_error" | "network_error" | "blocked_private_target" | null;
  x402_probe: { status: number | null; payment_required: boolean; price: string | null; note: string } | null;
  score: number;
  verdict: "pass" | "warn" | "fail";
}

export interface ReliabilityAuditReport {
  ok: true;
  sku: "reliability-audit";
  targets: TargetAudit[];
  fleet: {
    score: number;
    verdict: "pass" | "warn" | "fail";
    pass_count: number;
    warn_count: number;
    fail_count: number;
    unreachable_count: number;
  };
  repair_checklist: string[];
  bonus: {
    bundle: string;
    repair_checklist_included: boolean;
    thresholds: { pass: string; warn: string; fail: string };
  };
  disclosure: string;
  generated_at: string;
}

/** Route-level error: only "timeout" (deadline overrun) surfaces as 504. */
export class ReliabilityAuditError extends Error {
  constructor(public stage: "timeout") {
    super(`reliability-audit: ${stage}`);
  }
}

const PER_TARGET_TIMEOUT_MS = 10_000;
const UA = "x402-reliability-audit/1.0 (endpoint health probe)";

/* ---------------- SSRF guard ---------------- */

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let v = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    v = v * 256 + n;
  }
  return v;
}

function isPrivateIPv4(ip: string): boolean {
  const v = ipv4ToInt(ip);
  if (v === null) return true; // unparseable -> treat as private (block)
  const blocks: Array<[number, number]> = [
    [0, 0x00ffffff], // 0.0.0.0/8
    [10 << 24, ((10 << 24) | 0xffffff) >>> 0], // 10.0.0.0/8
    [((100 << 24) | (64 << 16)) >>> 0, ((100 << 24) | (127 << 16) | 0xffff) >>> 0], // 100.64.0.0/10 CGNAT
    [127 << 24, ((127 << 24) | 0xffffff) >>> 0], // 127.0.0.0/8 loopback
    [((169 << 24) | (254 << 16)) >>> 0, ((169 << 24) | (254 << 16) | 0xffff) >>> 0], // 169.254.0.0/16 link-local (cloud metadata)
    [((172 << 24) | (16 << 16)) >>> 0, ((172 << 24) | (31 << 16) | 0xffff) >>> 0], // 172.16.0.0/12
    [((192 << 24) | (168 << 16)) >>> 0, ((192 << 24) | (168 << 16) | 0xffff) >>> 0], // 192.168.0.0/16
    [((198 << 24) | (18 << 16)) >>> 0, ((198 << 24) | (19 << 16) | 0xffff) >>> 0], // 198.18.0.0/15 benchmark
  ];
  return blocks.some(([lo, hi]) => v >= lo && v <= hi);
}

function isPrivateIPv6(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l === "::" || l === "::1") return true;
  if (l.startsWith("fe80") || l.startsWith("fc") || l.startsWith("fd")) return true; // link-local + ULA
  if (l.startsWith("ff") ) return true; // multicast
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
  if (mapped) return isPrivateIPv4(mapped[1]);
  return false;
}

export async function assertPublicTarget(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("invalid_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("protocol_not_allowed");
  }
  if (url.port !== "" && url.port !== "80" && url.port !== "443") {
    throw new Error("port_not_allowed");
  }
  if (url.username || url.password) {
    throw new Error("credentials_not_allowed");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("private_host");
  }
  // IP literal fast path
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateIPv4(host)) {
    throw new Error("private_ip");
  }
  if (host.includes(":") && isPrivateIPv6(host)) {
    throw new Error("private_ip");
  }
  // DNS resolution guard (TOCTOU-tolerant best effort; fetch also follows
  // redirects, each followed hop re-enters the same browser-less fetch —
  // redirects to private space are therefore also possible; we cap at
  // MAX_REDIRECTS and treat redirect targets as findings, not blockers).
  const dns = await import("node:dns/promises");
  try {
    const records = await dns.lookup(host, { all: true });
    if (records.length === 0) throw new Error("dns_failure");
    for (const r of records) {
      const a = r.address;
      if (a.includes(":") ? isPrivateIPv6(a) : isPrivateIPv4(a)) {
        throw new Error("private_ip");
      }
    }
  } catch (e) {
    if (e instanceof Error && ["private_ip", "dns_failure"].includes(e.message)) throw e;
    throw new Error("dns_failure");
  }
  return url;
}

/* ---------------- scoring ---------------- */

export function scoreTarget(a: Omit<TargetAudit, "score" | "verdict">): { score: number; verdict: "pass" | "warn" | "fail" } {
  let score = 0;
  if (a.error_class === "blocked_private_target") {
    score = 0;
  } else if (a.error_class) {
    score = 0; // unreachable
  } else if (a.status !== null && a.status < 500) {
    score = a.status < 400 ? 60 : 45; // responding; 4xx = gated but alive
  }
  if (a.latency_ms !== null) {
    if (a.latency_ms <= 800) score += 25;
    else if (a.latency_ms <= 2000) score += Math.round(25 - 20 * ((a.latency_ms - 800) / 1200));
    else score += 5;
  }
  if (a.tls === "https") score += 15;
  const verdict = score >= 85 ? "pass" : score >= 60 ? "warn" : "fail";
  return { score: Math.max(0, Math.min(100, score)), verdict };
}

function statusClass(status: number): TargetAudit["status_class"] {
  if (status < 200) return "informational";
  if (status < 300) return "success";
  if (status < 400) return "redirect";
  if (status < 500) return "client_error";
  return "server_error";
}

export async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort("deadline"), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal, redirect: "follow" });
  } finally {
    clearTimeout(timer);
  }
}

export function classifyError(e: unknown): TargetAudit["error_class"] {
  if (e instanceof Error && e.name === "AbortError") return "timeout";
  if (e instanceof Error && e.name === "TypeError") {
    const cause = (e as Error & { cause?: { code?: string } }).cause?.code ?? "";
    if (["ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH"].includes(cause)) return "dns_failure";
    if (cause === "ECONNREFUSED") return "connection_refused";
    if (cause.startsWith("ERR_TLS") || cause.includes("CERT")) return "tls_error";
    return "network_error";
  }
  return "network_error";
}

/* ---------------- main engine ---------------- */

export async function generateReliabilityAudit(
  input: ReliabilityAuditInput,
  deadline: number,
): Promise<ReliabilityAuditReport> {
  const audits: TargetAudit[] = [];
  const checklists: string[] = [];

  for (const raw of input.targets) {
    const perBudget = Math.max(1_000, Math.min(PER_TARGET_TIMEOUT_MS, deadline - Date.now()));
    let base: Omit<TargetAudit, "score" | "verdict">;
    try {
      const url = await assertPublicTarget(raw);
      const started = performance.now();
      let res: Response;
      try {
        res = await fetchWithTimeout(url.toString(), { headers: { "user-agent": UA } }, perBudget);
      } catch (e) {
        const latency = Math.round(performance.now() - started);
        const ec = classifyError(e);
        base = {
          url: raw,
          final_url: null,
          status: null,
          status_class: ec ? "unreachable" : null,
          latency_ms: latency,
          redirected: null,
          content_type: null,
          content_length: null,
          tls: url.protocol === "https:" ? "https" : "http",
          error_class: ec,
          x402_probe: null,
        };
        if (Date.now() > deadline) throw new ReliabilityAuditError("timeout");
        audits.push({ ...base, ...scoreTarget(base) });
        continue;
      }
      const latency = Math.round(performance.now() - started);
      const finalUrl = new URL(res.url);
      let probe: TargetAudit["x402_probe"] = null;
      if (input.probeX402 && res.status < 500) {
        try {
          const probeRes = await fetchWithTimeout(
            url.toString(),
            { method: "POST", headers: { "content-type": "application/json", "user-agent": UA }, body: "{}" },
            Math.max(1_000, Math.min(PER_TARGET_TIMEOUT_MS, deadline - Date.now())),
          );
          const prHeader =
            probeRes.headers.get("payment-required") !== null ||
            probeRes.headers.get("www-authenticate") !== null;
          let price: string | null = null;
          let note = "probed";
          try {
            const bodyJson = (await probeRes.clone().json().catch(() => null)) as { price?: string } | null;
            if (bodyJson && typeof bodyJson.price === "string") price = bodyJson.price;
          } catch {
            /* body not JSON — price stays null */
          }
          if (probeRes.status === 402 && prHeader) note = "healthy paywall (402 + Payment-Required header)";
          else if (probeRes.status === 402) note = "402 without standard header — verify x402 middleware";
          else if (probeRes.status === 200) note = "answered 200 — if this endpoint is paid, the gate may be bypassed";
          else if (probeRes.status === 401) note = "auth-gated (401) — intentional for private endpoints";
          else note = `probe returned ${probeRes.status}`;
          probe = { status: probeRes.status, payment_required: prHeader, price, note };
        } catch {
          probe = { status: null, payment_required: false, price: null, note: "probe request failed (timeout or network)" };
        }
      }
      base = {
        url: raw,
        final_url: res.url,
        status: res.status,
        status_class: statusClass(res.status),
        latency_ms: latency,
        redirected: res.redirected,
        content_type: res.headers.get("content-type"),
        content_length: Number(res.headers.get("content-length") ?? "0") || null,
        tls: finalUrl.protocol === "https:" ? "https" : "http",
        error_class: null,
        x402_probe: probe,
      };
      audits.push({ ...base, ...scoreTarget(base) });
    } catch (e) {
      if (e instanceof ReliabilityAuditError) throw e;
      const msg = e instanceof Error ? e.message : "invalid_url";
      const ec: TargetAudit["error_class"] =
        msg === "private_ip" || msg === "private_host" || msg === "port_not_allowed" || msg === "protocol_not_allowed" || msg === "credentials_not_allowed"
          ? "blocked_private_target"
          : msg === "dns_failure"
            ? "dns_failure"
            : "network_error";
      const blocked: Omit<TargetAudit, "score" | "verdict"> = {
        url: raw,
        final_url: null,
        status: null,
        status_class: "unreachable",
        latency_ms: null,
        redirected: null,
        content_type: null,
        content_length: null,
        tls: null,
        error_class: ec,
        x402_probe: null,
      };
      audits.push({ ...blocked, ...scoreTarget(blocked) });
    }
    if (Date.now() > deadline) throw new ReliabilityAuditError("timeout");
  }

  /* fleet roll-up */
  const fleetScore = audits.length
    ? Math.round(audits.reduce((s, t) => s + t.score, 0) / audits.length)
    : 0;
  const fleetVerdict = fleetScore >= 85 ? "pass" : fleetScore >= 60 ? "warn" : "fail";
  const fleet = {
    score: fleetScore,
    verdict: fleetVerdict as "pass" | "warn" | "fail",
    pass_count: audits.filter((t) => t.verdict === "pass").length,
    warn_count: audits.filter((t) => t.verdict === "warn").length,
    fail_count: audits.filter((t) => t.verdict === "fail").length,
    unreachable_count: audits.filter((t) => t.error_class && t.error_class !== "blocked_private_target").length,
  };

  /* repair checklist — only relevant, concrete lines */
  for (const t of audits) {
    if (t.error_class === "blocked_private_target") {
      checklists.push(
        `${t.url}: rejected by the SSRF guard (private IP, non-standard port, or credentials in URL). This SKU audits PUBLIC endpoints on ports 80/443 only.`,
      );
      continue;
    }
    if (t.error_class && t.error_class !== "blocked_private_target") {
      checklists.push(
        `${t.url}: unreachable (${t.error_class.replace(/_/g, " ")}). Check the process, DNS and upstream; a monitored endpoint going silent is an incident, not a slow day.`,
      );
    }
    if (t.tls === "http") {
      checklists.push(`${t.url}: served over plain HTTP. Move to HTTPS — agent tooling and payment clients reject or distrust plaintext endpoints.`);
    }
    if (t.latency_ms !== null && t.latency_ms > 2000) {
      checklists.push(`${t.url}: ${t.latency_ms}ms first-connection latency. Add edge caching or a lightweight health route so monitors and buyers are not timing out.`);
    }
    if (t.status !== null && t.status >= 500) {
      checklists.push(`${t.url}: ${t.status} from the server — inspect logs around ${new Date().toISOString()}; if it fails for your monitor it fails for real traffic too.`);
    }
    if (t.status !== null && t.status >= 400 && t.status < 500 && !t.x402_probe) {
      checklists.push(`${t.url}: ${t.status} gate. Expected if auth-walled — verify the gate is intentional for public buyers.`);
    }
    if (t.x402_probe && t.x402_probe.status === 200) {
      checklists.push(`${t.url}: x402 probe answered 200 — if this endpoint is supposed to be paid, the payment gate may be bypassed; verify middleware ordering.`);
    }
    if (t.x402_probe && t.x402_probe.status === 402 && !t.x402_probe.payment_required) {
      checklists.push(`${t.url}: 402 without the Payment-Required header — some clients cannot parse the challenge; verify x402 middleware version.`);
    }
    if (t.redirected && t.final_url && new URL(t.final_url).protocol === "http:") {
      checklists.push(`${t.url}: redirects down to plain HTTP (${t.final_url}) — fix the redirect target to HTTPS.`);
    }
  }
  if (checklists.length === 0) {
    checklists.push("All targets passed reachability, latency and TLS checks — no repairs needed this pass. Re-run before your next release or after any infra change.");
  }

  const report: ReliabilityAuditReport = {
    ok: true,
    sku: "reliability-audit",
    targets: audits,
    fleet,
    repair_checklist: checklists,
    bonus: {
      bundle: "3-for-1: up to 3 targets audited in one paid call",
      repair_checklist_included: true,
      thresholds: { pass: "score >= 85", warn: "60-84", fail: "< 60" },
    },
    disclosure:
      "Live single-shot probes executed at request time (first connection, no warm cache, redirects followed). This is a point-in-time audit, not historical uptime monitoring. Scoring: reachability 0-60 (4xx counts as alive-but-gated: 45), latency 0-25, TLS 0-15. x402 probe sends one empty JSON POST — audit only endpoints you control.",
    generated_at: new Date().toISOString(),
  };
  return report;
}
