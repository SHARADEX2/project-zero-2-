/**
 * Engine: Directory Health Feed (SKU SB-02 — assignee mica; engine built
 * controller-side 2026-12-14 per owner directive "keep working on building
 * the SKUs" while the associate lane stays open for reports).
 *
 * The repetitive labor this sells: every x402 directory (x402 List, Ontario,
 * FiatDock, Agent402, Scout…) re-tests its listed endpoints daily to keep
 * health scores fresh. This returns a directory-import-ready batch: up to 50
 * public endpoints probed in one paid call, each row flat and deterministic
 * {url, status, ok, latency_ms, x402_alive, checked_at} so a pipeline can
 * map it straight into catalog rows.
 *
 * Probe core is REUSED from reliability-audit (SSRF guard + fetch with
 * timeout + error classification) — not forked. x402_alive is ALWAYS probed
 * (one empty-JSON POST): 402 + Payment-Required header = alive paywall.
 * Concurrency 10 keeps 50-URL batches inside the 120s route budget.
 */
import {
  assertPublicTarget,
  fetchWithTimeout,
  classifyError,
} from "@/lib/reliability-audit";

export interface DirectoryHealthInput {
  targets: string[];
}

export class DirectoryHealthError extends Error {
  constructor(
    public stage: "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "DirectoryHealthError";
  }
}

/** One directory-import row — flat, deterministic, stable field order. */
export interface DirectoryRow {
  url: string;
  status: number | null;
  ok: boolean;
  latency_ms: number | null;
  x402_alive: boolean;
  x402_price: string | null;
  error: string | null;
  checked_at: string;
}

const UA = "x402-directory-health/1.0 (batch directory probe)";
const CONCURRENCY = 10;
const PER_URL_CAP_MS = 9_000;
const PROBE_UA = "x402-directory-health/1.0 (x402 paywall probe)";

async function probeOne(url: string, deadline: number): Promise<DirectoryRow> {
  let status: number | null = null;
  let latency: number | null = null;
  let err: string | null = null;

  try {
    const target = await assertPublicTarget(url);
    const slice = Math.max(1_500, Math.min(PER_URL_CAP_MS, deadline - Date.now()));
    const started = performance.now();
    try {
      const res = await fetchWithTimeout(
        target.toString(),
        { headers: { "user-agent": UA } },
        slice,
      );
      status = res.status;
      latency = Math.round(performance.now() - started);
    } catch (e) {
      latency = Math.round(performance.now() - started);
      err = classifyError(e) ?? "network_error";
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "invalid_url";
    err =
      msg === "private_ip" || msg === "private_host" || msg === "port_not_allowed" || msg === "protocol_not_allowed" || msg === "credentials_not_allowed"
        ? "blocked_private_target"
        : msg === "dns_failure"
          ? "dns_failure"
          : "invalid_url";
  }

  /* x402_alive probe — ALWAYS on (this is what a directory cares about).
     One empty-JSON POST: 402 + Payment-Required header = healthy paywall. */
  let x402Alive = false;
  let x402Price: string | null = null;
  if (err === null && status !== null && status < 500) {
    try {
      const probeRes = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": PROBE_UA },
          body: "{}",
        },
        Math.max(1_000, Math.min(PER_URL_CAP_MS, deadline - Date.now())),
      );
      const headerPresent =
        probeRes.headers.get("payment-required") !== null ||
        probeRes.headers.get("www-authenticate") !== null;
      if (probeRes.status === 402 && headerPresent) {
        x402Alive = true;
        try {
          const bodyJson = (await probeRes.clone().json().catch(() => null)) as {
            price?: string;
          } | null;
          if (bodyJson && typeof bodyJson.price === "string") x402Price = bodyJson.price;
        } catch {
          /* body not JSON — price stays null */
        }
      }
    } catch {
      /* probe failed — x402_alive stays false (reported finding, not an error) */
    }
  }

  return {
    url,
    status,
    ok: status !== null && status < 500 && err === null,
    latency_ms: latency,
    x402_alive: x402Alive,
    x402_price: x402Price,
    error: err,
    checked_at: new Date().toISOString(),
  };
}

export async function generateDirectoryHealth(
  input: DirectoryHealthInput,
  deadline: number,
): Promise<Record<string, unknown>> {
  const urls = [...new Set(input.targets)]; // dedupe, keep first-seen order
  const rows: DirectoryRow[] = new Array(urls.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      if (Date.now() > deadline) throw new DirectoryHealthError("timeout", "deadline exceeded");
      rows[i] = await probeOne(urls[i], deadline);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker),
  );

  const alive = rows.filter((r) => r.ok).length;
  const x402AliveCount = rows.filter((r) => r.x402_alive).length;
  const slowest = rows.reduce(
    (acc, r) => ((r.latency_ms ?? 0) > (acc.latency_ms ?? 0) ? r : acc),
    rows[0],
  );

  return {
    ok: true,
    sku: "directory-health",
    rows,
    batch: {
      total: rows.length,
      duplicates_removed: input.targets.length - urls.length,
      alive,
      dead: rows.length - alive,
      x402_alive_count: x402AliveCount,
      x402_gate_missing: alive - x402AliveCount,
      slowest_url: slowest ? slowest.url : null,
      slowest_ms: slowest ? slowest.latency_ms : null,
    },
    import: {
      schema_version: "directory-health/1",
      shape: "rows[i] maps 1:1 to a catalog entry: url, status, ok, latency_ms, x402_alive, checked_at",
      freshness: "single-shot probes at request time — rows are point-in-time, not uptime history",
    },
    bonus: {
      bundle: `50-for-1: up to 50 endpoints health-checked in one paid call, x402_alive included`,
    },
    disclosure:
      "Live single-shot probes at request time (GET for reachability/latency + one empty-JSON POST for the x402 paywall). No caching, no fabrication. Target-level failures are reported findings, never a >=500 from us. Probe only endpoints you are entitled to test.",
    generated_at: new Date().toISOString(),
  };
}
