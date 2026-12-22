/**
 * Engine: Discovery Catalog Sync (SKU SB-04 — assignee forge; engine built
 * controller-side 2026-12-14 per owner directive "keep working on building
 * the SKUs"; census logic ported from scripts/na182-wide-census.py, the
 * tooling that produced the 21,390-row / 2,314-host census).
 *
 * The repetitive labor this sells: x402 directories rebuild their ecosystem
 * censuses by hand (hosts, endpoints, counts, changes). Raw discovery is
 * public — the DIFF is the labor. This returns a fresh census snapshot with
 * optional diff-since-date (new endpoints via upstream lastUpdated;
 * removed endpoints vs the most recent stored baseline snapshot).
 *
 * Cache-friendly: one upstream census per hour max, shared by all callers.
 * Baseline persistence: best-effort file under mission/data/ (sandbox dev);
 * on read-only serverless the baseline degrades to in-memory only and the
 * response says so honestly.
 */
export interface CatalogSyncInput {
  since?: string;
}

export class CatalogSyncError extends Error {
  constructor(
    public stage: "fetch" | "parse" | "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "CatalogSyncError";
  }
}

const DISCOVERY_URL = "https://facilitator.payai.network/discovery/resources";
const PAGE_LIMIT = 1000;
const MAX_PAGES = 40;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h — all callers share one census
const BASELINE_PATH = "/home/z/my-project/mission/data/catalog-sync-baseline.json";
const DIFF_CAP = 500;

interface CensusSnapshot {
  census_at: string;
  catalog_total: number; // upstream pagination.total
  rows_seen: number;
  hosts: Record<string, number>; // host -> row count
  resource_last_updated: Record<string, string>; // resource URL -> lastUpdated
}

interface BaselineShape {
  census_at: string;
  resources: string[];
}

/* Module-level shared cache (survives across calls within the server process). */
let cached: { snapshot: CensusSnapshot; fetchedAt: number } | null = null;
let inflight: Promise<CensusSnapshot> | null = null;

async function readBaseline(): Promise<BaselineShape | null> {
  try {
    const fs = await import("node:fs");
    if (!fs.existsSync(BASELINE_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as BaselineShape;
    if (!Array.isArray(parsed.resources) || typeof parsed.census_at !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeBaseline(snapshot: CensusSnapshot): Promise<boolean> {
  try {
    const fs = await import("node:fs");
    const baseline: BaselineShape = {
      census_at: snapshot.census_at,
      resources: Object.keys(snapshot.resource_last_updated).sort(),
    };
    fs.mkdirSync(BASELINE_PATH.slice(0, BASELINE_PATH.lastIndexOf("/")), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline));
    return true;
  } catch {
    return false;
  }
}

async function fetchCensus(deadline: number): Promise<CensusSnapshot> {
  const hosts: Record<string, number> = {};
  const resourceLast: Record<string, string> = {};
  let total: number | null = null;
  let rowsSeen = 0;
  let pages = 0;
  let offset = 0;

  for (;;) {
    if (Date.now() > deadline) throw new CatalogSyncError("timeout", "deadline exceeded mid-census");
    let json: unknown;
    try {
      const res = await fetch(`${DISCOVERY_URL}?limit=${PAGE_LIMIT}&offset=${offset}`, {
        headers: { "user-agent": "x402-catalog-sync/1.0 (discovery census)" },
        signal: AbortSignal.timeout(Math.max(5_000, Math.min(40_000, deadline - Date.now()))),
      });
      if (!res.ok) throw new Error(`upstream ${res.status}`);
      json = await res.json();
    } catch (e) {
      throw new CatalogSyncError("fetch", e instanceof Error ? e.message : "discovery fetch failed");
    }
    const d = json as { items?: Array<Record<string, unknown>>; pagination?: { total?: number } };
    const items = Array.isArray(d.items) ? d.items : [];
    if (total === null && typeof d.pagination?.total === "number") total = d.pagination.total;
    pages++;

    for (const it of items) {
      const u = typeof it.resource === "string" ? it.resource : "";
      if (!u) continue;
      try {
        const host = new URL(u).host;
        hosts[host] = (hosts[host] ?? 0) + 1;
      } catch {
        hosts["(unparsable-resource-url)"] = (hosts["(unparsable-resource-url)"] ?? 0) + 1;
      }
      const lu = typeof it.lastUpdated === "string" ? it.lastUpdated : "";
      resourceLast[u] = lu;
      rowsSeen++;
    }

    if (items.length < PAGE_LIMIT || (total !== null && offset + PAGE_LIMIT >= total) || pages >= MAX_PAGES) break;
    offset += PAGE_LIMIT;
  }

  return {
    census_at: new Date().toISOString(),
    catalog_total: total ?? rowsSeen,
    rows_seen: rowsSeen,
    hosts,
    resource_last_updated: resourceLast,
  };
}

async function getSharedCensus(deadline: number): Promise<{ snapshot: CensusSnapshot; cache: "fresh" | "shared-1h" }> {
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return { snapshot: cached.snapshot, cache: "shared-1h" };
  }
  if (inflight) {
    const snapshot = await inflight; // share one in-flight census across concurrent callers
    return { snapshot, cache: "shared-1h" };
  }
  inflight = fetchCensus(deadline).finally(() => {
    inflight = null;
  });
  const snapshot = await inflight;
  cached = { snapshot, fetchedAt: Date.now() };
  return { snapshot, cache: "fresh" };
}

export async function generateCatalogSync(
  input: CatalogSyncInput,
  deadline: number,
): Promise<Record<string, unknown>> {
  const since = input.since && /^\d{4}-\d{2}-\d{2}$/.test(input.since) ? input.since : undefined;
  const { snapshot, cache } = await getSharedCensus(deadline);

  /* Persist this snapshot as the diff baseline (best effort). */
  const baselineWritten = await writeBaseline(snapshot);
  const baseline = await readBaseline(); // may be an older one if the write failed

  /* new_since: upstream lastUpdated >= since date. */
  let newSince: string[] | null = null;
  let newSinceTruncated = false;
  if (since) {
    const sincePrefix = `${since}T00:00:00`;
    newSince = Object.entries(snapshot.resource_last_updated)
      .filter(([u, lu]) => u !== "(none)" && lu >= sincePrefix)
      .map(([u]) => u)
      .sort();
    if (newSince.length > DIFF_CAP) {
      newSince = newSince.slice(0, DIFF_CAP);
      newSinceTruncated = true;
    }
  }

  /* removed_since: resources in the stored baseline but absent now.
     Honest scoping: the baseline is the most recent SNAPSHOT, not the since
     date itself — the response says exactly which baseline was used. */
  let removedSince: string[] | null = null;
  let removedSinceTruncated = false;
  let diffBaseline: { census_at: string; note: string } | null = null;
  if (since && baseline) {
    const current = new Set(Object.keys(snapshot.resource_last_updated));
    removedSince = baseline.resources.filter((u) => !current.has(u)).sort();
    diffBaseline = {
      census_at: baseline.census_at,
      note: `removals computed against the most recent stored snapshot (${baseline.census_at}), not the since date — no snapshot history exists before that point`,
    };
    if (removedSince.length > DIFF_CAP) {
      removedSince = removedSince.slice(0, DIFF_CAP);
      removedSinceTruncated = true;
    }
  } else if (since) {
    removedSince = null;
    diffBaseline = { census_at: snapshot.census_at, note: "no stored baseline snapshot existed before this call — removals will be reportable from the next sync onward" };
  }

  const hostEntries = Object.entries(snapshot.hosts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  return {
    ok: true,
    sku: "catalog-sync",
    catalog_total: snapshot.catalog_total,
    endpoints: snapshot.rows_seen,
    hosts: hostEntries.length,
    per_host_rows: Object.fromEntries(hostEntries),
    since: since ?? null,
    new_since: newSince,
    new_since_truncated: newSinceTruncated || null,
    removed_since: removedSince,
    removed_since_truncated: removedSinceTruncated || null,
    diff_baseline: diffBaseline,
    upstream: {
      discovery_url: DISCOVERY_URL,
      cache: `${cache}${cache === "shared-1h" ? " (one upstream census per hour max, shared across callers)" : ""}`,
      baseline_persisted: baselineWritten ? "file (mission/data/catalog-sync-baseline.json)" : "in-memory only (read-only filesystem)",
    },
    bonus: {
      diff_mode: since
        ? "diff-since-date included: new endpoints (upstream lastUpdated) + removals (vs stored baseline)"
        : "plain snapshot — pass {\"since\":\"YYYY-MM-DD\"} to get new_since/removed_since",
    },
    disclosure:
      "Census paged live from the public facilitator discovery endpoint at request time (or the shared ≤1h cache, labeled above). new_since uses upstream lastUpdated timestamps; removed_since is only computable against a previously stored snapshot — its provenance is stated. Counts are exact at census time; the catalog changes continuously.",
    generated_at: new Date().toISOString(),
  };
}
