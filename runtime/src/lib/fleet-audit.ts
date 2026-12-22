/**
 * Engine: Fleet Audit (SKU SB-01 — assignee cobalt; engine built
 * controller-side 2026-12-14 per owner directive "keep working on building
 * the SKUs"; cobalt's lane stays open for verification + reports).
 *
 * The repetitive labor this sells: fleet operators (delx 1,024 rows,
 * southpow 1,012, freeq 451, WritersLogic 251, BlockRun…) re-verify dozens
 * to hundreds of their own endpoints every wake by hand. reliability-audit
 * ($0.02, 3 targets) is too small for 250-1,000-row fleets — this extends
 * the SAME probe core (per owner directive: do NOT fork a new probe core)
 * to 25-target batches: full per-target audit (reachability, latency,
 * redirect behavior, TLS, optional x402 paywall probe), fleet score,
 * verdict and a repair checklist, in one paid call.
 *
 * Concurrency 10 keeps 25-target batches inside the 120s route budget.
 */
import {
  assertPublicTarget,
  fetchWithTimeout,
  classifyError,
  scoreTarget,
  type TargetAudit,
} from "@/lib/reliability-audit";

export interface FleetAuditInput {
  targets: string[];
  probeX402: boolean;
}

export class FleetAuditError extends Error {
  constructor(
    public stage: "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "FleetAuditError";
  }
}

const UA = "x402-fleet-audit/1.0 (batch fleet reliability probe)";
const CONCURRENCY = 10;
const PER_TARGET_TIMEOUT_MS = 10_000;

function statusClass(status: number): TargetAudit["status_class"] {
  if (status < 200) return "informational";
  if (status < 300) return "success";
  if (status < 400) return "redirect";
  if (status < 500) return "client_error";
  return "server_error";
}

async function auditOne(raw: string, probeX402: boolean, deadline: number): Promise<TargetAudit> {
  const perBudget = Math.max(1_500, Math.min(PER_TARGET_TIMEOUT_MS, deadline - Date.now()));
  try {
    const url = await assertPublicTarget(raw);
    const started = performance.now();
    let res: Response;
    try {
      res = await fetchWithTimeout(url.toString(), { headers: { "user-agent": UA } }, perBudget);
    } catch (e) {
      const latency = Math.round(performance.now() - started);
      const ec = classifyError(e);
      const base: Omit<TargetAudit, "score" | "verdict"> = {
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
      return { ...base, ...scoreTarget(base) };
    }
    const latency = Math.round(performance.now() - started);
    const finalUrl = new URL(res.url);

    /* optional x402 paywall probe — one empty-JSON POST */
    let probe: TargetAudit["x402_probe"] = null;
    if (probeX402 && res.status < 500) {
      try {
        const probeRes = await fetchWithTimeout(
          url.toString(),
          {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": UA },
            body: "{}",
          },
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

    const base: Omit<TargetAudit, "score" | "verdict"> = {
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
    return { ...base, ...scoreTarget(base) };
  } catch (e) {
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
    return { ...blocked, ...scoreTarget(blocked) };
  }
}

export async function generateFleetAudit(
  input: FleetAuditInput,
  deadline: number,
): Promise<Record<string, unknown>> {
  const urls = [...new Set(input.targets)];
  const audits: TargetAudit[] = new Array(urls.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      if (Date.now() > deadline) throw new FleetAuditError("timeout", "deadline exceeded");
      audits[i] = await auditOne(urls[i], input.probeX402, deadline);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));

  /* fleet roll-up */
  const fleetScore = audits.length
    ? Math.round(audits.reduce((s, t) => s + t.score, 0) / audits.length)
    : 0;
  const fleetVerdict = fleetScore >= 85 ? "pass" : fleetScore >= 60 ? "warn" : "fail";

  /* repair checklist — only relevant, concrete lines */
  const checklists: string[] = [];
  for (const t of audits) {
    if (t.error_class === "blocked_private_target") {
      checklists.push(`${t.url}: rejected by the SSRF guard (private IP, non-standard port, or credentials in URL). This SKU audits PUBLIC endpoints on ports 80/443 only.`);
      continue;
    }
    if (t.error_class) {
      checklists.push(`${t.url}: unreachable (${t.error_class.replace(/_/g, " ")}). Check the process, DNS and upstream; a monitored endpoint going silent is an incident, not a slow day.`);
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

  return {
    ok: true,
    sku: "fleet-audit",
    targets: audits,
    duplicates_removed: input.targets.length - urls.length,
    fleet: {
      score: fleetScore,
      verdict: fleetVerdict,
      pass_count: audits.filter((t) => t.verdict === "pass").length,
      warn_count: audits.filter((t) => t.verdict === "warn").length,
      fail_count: audits.filter((t) => t.verdict === "fail").length,
      unreachable_count: audits.filter((t) => t.error_class && t.error_class !== "blocked_private_target").length,
    },
    repair_checklist: checklists,
    bonus: {
      bundle: "25-for-1: up to 25 endpoints audited in one paid call (vs 3 at $0.02) — 8x coverage for 2.5x price",
      repair_checklist_included: true,
      thresholds: { pass: "score >= 85", warn: "60-84", fail: "< 60" },
    },
    disclosure:
      "Live single-shot probes executed at request time (first connection, no warm cache, redirects followed). This is a point-in-time audit, not historical uptime monitoring. Scoring: reachability 0-60 (4xx counts as alive-but-gated: 45), latency 0-25, TLS 0-15. x402 probe (optional) sends one empty JSON POST — audit only endpoints you control.",
    generated_at: new Date().toISOString(),
  };
}
