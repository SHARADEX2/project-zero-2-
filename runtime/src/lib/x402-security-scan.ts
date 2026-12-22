/**
 * Engine: x402 Security Scan (SKU SB-05 — controller-side build 2026-12-16 s407
 * per owner directive "now build 4 SKUs for next targets, build them with top quality".
 * Segment: infra/security operators — t54-labs x402-secure, BlockRun, vAPI, proofofian.)
 *
 * The repetitive labor this sells: paid-endpoint operators manually review their own
 * x402 surfaces for security posture — TLS enforcement, challenge-field hygiene,
 * payTo validity, advertised-vs-charged price drift, security headers, discovery
 * surfaces. This SKU does the whole pass in one paid call, per target, with a
 * severity-ranked findings list and a remediation checklist.
 *
 * Relationship to x402-conformance (no overlap): conformance validates PROTOCOL
 * field-level correctness of one challenge; security-scan is a multi-vector
 * SECURITY posture pass (TLS, headers, payTo risk, price-drift, discovery reach)
 * across up to 10 targets.
 *
 * Reuses the reliability-audit probe core (assertPublicTarget / fetchWithTimeout /
 * classifyError) — no fork, per sku-build-spec.
 */
import {
  assertPublicTarget,
  fetchWithTimeout,
  classifyError,
} from "@/lib/reliability-audit";

export interface SecurityScanInput {
  targets: string[];
}

export type FindingSeverity = "high" | "medium" | "low" | "info";

export interface Finding {
  code: string;
  severity: FindingSeverity;
  detail: string;
}

export interface TargetSecurityCheck {
  url: string;
  final_url: string | null;
  reachable: boolean;
  error_class: string | null;
  /** Did the endpoint return a live 402 challenge? */
  challenge_present: boolean;
  price_charged: string | null;
  pay_to: string | null;
  network_declared: string | null;
  /** Price advertised in the target's own /llms.txt for this resource (best-effort). */
  price_advertised: string | null;
  price_drift: boolean | null;
  tls_enforced: boolean | null;
  headers: { hsts: boolean; x_content_type_options: boolean; csp: boolean; referrer_policy: boolean };
  payto_risk_flags: string[];
  discovery: { llms_txt: boolean; well_known_x402: boolean };
  findings: Finding[];
  score: number;
  verdict: "pass" | "warn" | "fail";
}

export interface SecurityScanReport {
  ok: boolean;
  sku: "x402-security-scan";
  targets: TargetSecurityCheck[];
  fleet: {
    score: number;
    verdict: "pass" | "warn" | "fail";
    pass_count: number;
    warn_count: number;
    fail_count: number;
    unreachable_count: number;
    high_severity_findings: number;
  };
  remediation_checklist: string[];
  generated_at: string;
}

export class SecurityScanError extends Error {
  constructor(
    public stage: "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "SecurityScanError";
  }
}

const UA = "x402-security-scan/1.0 (paid-endpoint security posture scan)";
const PER_TARGET_TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EIP155 = /^eip155:\d+$/;

/** payTo risk heuristics — display-grade, never a scam accusation. */
function payToRiskFlags(payTo: string | null): string[] {
  if (!payTo) return ["missing payTo — challenge cannot be paid; buyers will not route funds"];
  const flags: string[] = [];
  if (!EVM_ADDRESS.test(payTo)) flags.push("payTo is not a valid 20-byte EVM address");
  if (payTo !== payTo.toLowerCase() && !/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    flags.push("payTo mixes cases without EIP-55 checksum hygiene");
  }
  if (/^0x0{38}[0-9a-fA-F]{2}$/.test(payTo) || payTo.toLowerCase() === "0x0000000000000000000000000000000000000000") {
    flags.push("payTo is the zero address — funds would burn");
  }
  return flags;
}

function parsePrice(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw.trim();
}

/** Best-effort: pull the target's /llms.txt and find the advertised price for this path. */
async function advertisedPrice(origin: URL, path: string, deadline: number): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `${origin.protocol}//${origin.host}/llms.txt`,
      { headers: { "User-Agent": UA }, redirect: "follow" },
      Math.min(6_000, Math.max(1, deadline - Date.now())),
    );
    if (!res.ok) return null;
    const text = await res.text();
    // Look for "path … $X" or "path — price" patterns in table/heading lines mentioning the path.
    const lines = text.split("\n").filter((l) => l.includes(path));
    const priceRe = /\$\s?([0-9]+(?:\.[0-9]+)?)/;
    for (const line of lines) {
      const m = priceRe.exec(line);
      if (m) return `$${m[1]}`;
    }
    return null;
  } catch {
    return null;
  }
}

function scoreTarget(t: Omit<TargetSecurityCheck, "score" | "verdict">): { score: number; verdict: TargetSecurityCheck["verdict"] } {
  let score = 100;
  for (const f of t.findings) {
    if (f.severity === "high") score -= 30;
    else if (f.severity === "medium") score -= 12;
    else if (f.severity === "low") score -= 5;
  }
  score = Math.max(0, Math.min(100, score));
  const verdict: TargetSecurityCheck["verdict"] = score >= 90 ? "pass" : score >= 60 ? "warn" : "fail";
  return { score, verdict };
}

async function scanOne(rawUrl: string, deadline: number): Promise<TargetSecurityCheck> {
  const findings: Finding[] = [];
  const url = await assertPublicTarget(rawUrl);
  const base: Omit<TargetSecurityCheck, "score" | "verdict"> = {
    url: rawUrl,
    final_url: null,
    reachable: false,
    error_class: null,
    challenge_present: false,
    price_charged: null,
    pay_to: null,
    network_declared: null,
    price_advertised: null,
    price_drift: null,
    tls_enforced: null,
    headers: { hsts: false, x_content_type_options: false, csp: false, referrer_policy: false },
    payto_risk_flags: [],
    discovery: { llms_txt: false, well_known_x402: false },
    findings,
  };

  if (url.protocol === "http:") {
    findings.push({ code: "NO_TLS", severity: "high", detail: "target serves over plain http:// — payment context data is unencrypted" });
    base.tls_enforced = false;
  }

  let res: Response | null = null;
  try {
    res = await fetchWithTimeout(
      url.toString(),
      { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": UA }, body: "{}", redirect: "follow" },
      Math.min(PER_TARGET_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
    );
    base.reachable = true;
    base.final_url = res.url || url.toString();
    if (url.protocol === "https:") base.tls_enforced = true;

    const h = res.headers;
    base.headers = {
      hsts: h.has("strict-transport-security"),
      x_content_type_options: h.has("x-content-type-options"),
      csp: h.has("content-security-policy"),
      referrer_policy: h.has("referrer-policy"),
    };

    if (res.status === 402) {
      const header = h.get("payment-required") ?? h.get("x-payment-required");
      if (!header) {
        findings.push({ code: "402_NO_CHALLENGE_HEADER", severity: "high", detail: "HTTP 402 returned but no Payment-Required header — x402 buyers cannot pay" });
      } else {
        base.challenge_present = true;
        try {
          const pad = "=".repeat((-header.length % 4 + 4) % 4);
          const json = Buffer.from(header.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8");
          const challenge = JSON.parse(json) as { accepts?: Array<{ payTo?: unknown; network?: unknown; amount?: unknown; asset?: unknown }>; x402Version?: unknown };
          const term = challenge.accepts?.[0] ?? {};
          base.pay_to = parsePrice(term.payTo);
          base.network_declared = parsePrice(term.network);
          base.price_charged = parsePrice(term.amount);
          if (challenge.x402Version !== 2) {
            findings.push({ code: "VERSION_NOT_V2", severity: "medium", detail: `challenge advertises x402Version ${JSON.stringify(challenge.x402Version)} — v2 is the current spec` });
          }
          base.payto_risk_flags = payToRiskFlags(base.pay_to);
          for (const flag of base.payto_risk_flags) {
            findings.push({ code: "PAYTO_RISK", severity: "high", detail: flag });
          }
          if (base.network_declared && !EIP155.test(base.network_declared)) {
            findings.push({ code: "NETWORK_FORMAT", severity: "medium", detail: `network "${base.network_declared}" is not a valid eip155:<chainId>` });
          }
          if (base.price_charged && !/^\$?[0-9]+(\.[0-9]+)?$/.test(base.price_charged)) {
            findings.push({ code: "PRICE_FORMAT", severity: "low", detail: `amount "${base.price_charged}" is not a plain decimal price string` });
          }
        } catch {
          findings.push({ code: "CHALLENGE_UNDECODABLE", severity: "high", detail: "Payment-Required header present but not base64url JSON — challenge is unusable" });
        }
      }
    } else {
      findings.push({ code: "NO_402_PAYWALL", severity: "low", detail: `endpoint returned ${res.status} without a paywall — if this is the paid route, x402 buyers will not see a challenge` });
    }

    // Security headers on the paid route (medium only when missing entirely).
    if (!base.headers.hsts && url.protocol === "https:") {
      findings.push({ code: "NO_HSTS", severity: "low", detail: "no Strict-Transport-Security header on the paid route" });
    }
    if (!base.headers.x_content_type_options) {
      findings.push({ code: "NO_XCTO", severity: "low", detail: "no X-Content-Type-Options: nosniff header on the paid route" });
    }

    // Advertised-vs-charged price drift (only meaningful when both sides known).
    base.price_advertised = await advertisedPrice(url, url.pathname, deadline);
    if (base.price_advertised && base.price_charged) {
      const charged = base.price_charged.replace("$", "");
      const advertised = base.price_advertised.replace("$", "");
      base.price_drift = charged !== advertised;
      if (base.price_drift) {
        findings.push({ code: "PRICE_DRIFT", severity: "medium", detail: `catalog advertises ${base.price_advertised} but the live challenge charges ${base.price_charged} — buyers distrust drifting catalogs` });
      }
    } else {
      base.price_drift = null;
    }

    // Discovery surfaces (info when missing).
    try {
      const wk = await fetchWithTimeout(`${url.protocol}//${url.host}/.well-known/x402`, { headers: { "User-Agent": UA } }, Math.min(5_000, Math.max(1, deadline - Date.now())));
      base.discovery.well_known_x402 = wk.ok;
    } catch {
      base.discovery.well_known_x402 = false;
    }
    if (!base.discovery.well_known_x402) {
      findings.push({ code: "NO_WELLKNOWN", severity: "info", detail: "/.well-known/x402 unreachable — agent crawlers lose a discovery surface" });
    }
    if (base.price_advertised !== null) base.discovery.llms_txt = true;
    else {
      findings.push({ code: "NO_LLMS_TXT", severity: "info", detail: "/llms.txt missing or has no price lines — crawler discovery degraded" });
    }
  } catch (e) {
    base.error_class = classifyError(e);
    findings.push({ code: "UNREACHABLE", severity: "high", detail: `target unreachable (${base.error_class}) — audit the deployment before selling traffic to it` });
  }

  const { score, verdict } = scoreTarget(base);
  return { ...base, score, verdict };
}

export async function generateSecurityScan(
  input: SecurityScanInput,
  deadline: number,
): Promise<SecurityScanReport> {
  const targets = input.targets;
  const results: TargetSecurityCheck[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      results[i] = await scanOne(targets[i], deadline);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  if (Date.now() > deadline) throw new SecurityScanError("timeout", "security scan exceeded its time budget");

  const pass = results.filter((r) => r.verdict === "pass").length;
  const warn = results.filter((r) => r.verdict === "warn").length;
  const fail = results.filter((r) => r.verdict === "fail").length;
  const unreachable = results.filter((r) => !r.reachable).length;
  const high = results.reduce((n, r) => n + r.findings.filter((f) => f.severity === "high").length, 0);
  const fleetScore = Math.round(results.reduce((s, r) => s + r.score, 0) / results.length);

  const checklist: string[] = [];
  if (high > 0) checklist.push(`Fix the ${high} high-severity finding(s) first — any PAYTO_RISK or CHALLENGE_UNDECODABLE finding blocks real payments.`);
  if (unreachable > 0) checklist.push(`${unreachable} target(s) unreachable — verify deployment/DNS before routing paid traffic.`);
  if (results.some((r) => r.price_drift === true)) checklist.push("Reconcile advertised vs charged prices (PRICE_DRIFT) — publish the corrected /llms.txt or fix the challenge amount.");
  if (results.some((r) => !r.headers.hsts)) checklist.push("Add Strict-Transport-Security on HTTPS routes.");
  if (results.some((r) => !r.discovery.well_known_x402)) checklist.push("Publish /.well-known/x402 so agent crawlers can discover the paywall.");
  if (checklist.length === 0) checklist.push("All targets passed the security posture pass — no repairs needed this scan.");

  const fleetScoreClamped = Math.max(0, Math.min(100, fleetScore));
  return {
    ok: true,
    sku: "x402-security-scan",
    targets: results,
    fleet: {
      score: fleetScoreClamped,
      verdict: fleetScoreClamped >= 90 ? "pass" : fleetScoreClamped >= 60 ? "warn" : "fail",
      pass_count: pass,
      warn_count: warn,
      fail_count: fail,
      unreachable_count: unreachable,
      high_severity_findings: high,
    },
    remediation_checklist: checklist,
    generated_at: new Date().toISOString(),
  };
}
