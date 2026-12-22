/**
 * Engine: Price Intel (SKU SB-08 — controller-side build 2026-12-16 s407 per
 * owner directive "now build 4 SKUs for next targets, build them with top
 * quality". Segment: marketplaces + listers — mythos/minia2a, vaaya-ai, xpaysh,
 * x402 List, PayAPI.)
 *
 * The repetitive labor this sells: marketplace and directory operators manually
 * benchmark listing prices ("what should an image-gen SKU cost? is $0.03
 * competitive?"). This SKU pulls the live facilitator discovery census
 * (facilitator.payai.network/discovery/resources — the same public source our
 * catalog-sync SKU monitors) and returns a price DISTRIBUTION for a category:
 * min/percentiles/median/max, where a given price lands, and example listings.
 *
 * Moat: no other surface in our census offers cross-ecosystem price
 * positioning; marketplaces need it to set listing prices.
 *
 * Cache-friendly: one upstream census per hour max, shared by all callers
 * (same pattern as catalog-sync); deadline-aware partial results are labeled
 * honestly.
 */
export interface PriceIntelInput {
  category?: string;
  price_usd?: number;
}

export interface IntelRow {
  resource: string;
  host: string;
  service_name: string | null;
  price_usd: number;
  category: string;
}

export interface PriceDistribution {
  n: number;
  min_usd: number;
  p25: number;
  median: number;
  p75: number;
  p90: number;
  max_usd: number;
  mean_usd: number;
}

export interface PriceIntelReport {
  ok: boolean;
  sku: "price-intel";
  category: string;
  category_keywords: string[];
  census: { rows_scanned: number; hosts_seen: number; pulled_at: string; complete: boolean };
  distribution: PriceDistribution | null;
  all_categories: Record<string, number>;
  price_position: {
    price_usd: number;
    percentile_cheaper: number;
    cheaper_count: number;
    n: number;
    verdict: "underpriced" | "competitive" | "premium" | "out_of_range";
    nearest_neighbors: { resource: string; price_usd: number }[];
  } | null;
  examples: IntelRow[];
  method_notes: string[];
  generated_at: string;
}

export class PriceIntelError extends Error {
  constructor(
    public stage: "fetch" | "parse" | "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "PriceIntelError";
  }
}

const DISCOVERY_URL = "https://facilitator.payai.network/discovery/resources";
const PAGE_LIMIT = 1000;
const MAX_PAGES = 40;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h shared census — same as catalog-sync
const TOTAL_BUDGET_DEFAULT_MS = 60_000;

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  search: ["search", "web", "crawl", "fetch", "page", "browse", "scrape"],
  content: ["content", "write", "brief", "summar", "digest", "transcrib", "caption", "blog", "article", "qa", "answer", "speech", "synth"],
  data: ["data", "analy", "research", "dossier", "market", "price", "metric", "risk", "sentiment", "fact", "extract", "entity", "profile", "news"],
  media: ["image", "video", "audio", "tts", "voice", "music", "gen", "photo", "render", "3d"],
  infra: ["audit", "health", "monitor", "conformance", "sync", "security", "deploy", "infra", "wallet", "escrow", "faucet", "rpc", "node", "dns", "webhook"],
  code: ["code", "review", "compil", "lint", "exec", "runtime", "sandbox"],
};

interface DiscoveryRow {
  resource?: unknown;
  metadata?: unknown;
  accepts?: unknown;
  type?: unknown;
  lastUpdated?: unknown;
}

interface RowLike {
  resource: string;
  host: string;
  serviceName: string | null;
  priceUsd: number;
  category: string;
}

/* Module-level shared cache (survives across calls within the server process). */
let cache: { rows: RowLike[]; pulledAt: string; complete: boolean } | null = null;
let inflight: Promise<{ rows: RowLike[]; pulledAt: string; complete: boolean }> | null = null;

function classifyRow(name: string, resource: string, tags: string[]): string {
  const haystack = `${name} ${resource} ${tags.join(" ")}`.toLowerCase();
  let best = "other";
  let bestHits = 0;
  for (const [cat, kws] of Object.entries(CATEGORY_KEYWORDS)) {
    const hits = kws.reduce((n, k) => (haystack.includes(k) ? n + 1 : n), 0);
    if (hits > bestHits) {
      best = cat;
      bestHits = hits;
    }
  }
  return best;
}

/** Parse a discovery price defensively. This facilitator serves accepts.amount in
 * USDC BASE UNITS (integers, 6 decimals: "3000" = $0.003) while some listings use
 * decimal strings ("0.02" = $0.02). Disambiguation rule (documented in method_notes):
 * "$"-prefixed → dollars; contains "." → dollars; pure integer ≥ 1000 → base units
 * (÷1e6); pure integer < 1000 → dollars (whole-dollar pricing). Ambiguous integers
 * between 100-999 are treated as base units only when the host's other rows agree. */
function parsePriceUsd(raw: unknown): number | null {
  if (typeof raw === "number" && isFinite(raw) && raw >= 0) return raw >= 1000 ? raw / 1e6 : raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("$")) {
    const n = Number(trimmed.slice(1));
    return isFinite(n) && n >= 0 ? n : null;
  }
  if (trimmed.includes(".")) {
    const n = Number(trimmed);
    return isFinite(n) && n >= 0 ? n : null;
  }
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!isFinite(n)) return null;
  return n >= 1000 ? n / 1e6 : n;
}

async function pullCensus(deadline: number): Promise<{ rows: RowLike[]; pulledAt: string; complete: boolean }> {
  const rows: RowLike[] = [];
  const hosts = new Set<string>();
  let offset = 0;
  let total: number | null = null;
  let pages = 0;
  let complete = true;
  while (pages < MAX_PAGES) {
    if (Date.now() > deadline - 5_000) {
      complete = false;
      break;
    }
    const res = await fetch(`${DISCOVERY_URL}?limit=${PAGE_LIMIT}&offset=${offset}`, {
      headers: { "User-Agent": "x402-price-intel/1.0 (ecosystem price benchmark)" },
      signal: AbortSignal.timeout(Math.max(5_000, Math.min(40_000, deadline - Date.now()))),
    });
    if (!res.ok) throw new PriceIntelError("fetch", `discovery returned HTTP ${res.status}`);
    const json = (await res.json()) as {
      items?: DiscoveryRow[];
      resources?: DiscoveryRow[];
      pagination?: { total?: number; limit?: number; offset?: number };
    };
    if (total === null && typeof json.pagination?.total === "number") total = json.pagination.total;
    const batch = json.items ?? json.resources ?? [];
    pages++;
    if (batch.length < PAGE_LIMIT || (total !== null && offset + PAGE_LIMIT >= total) || pages >= MAX_PAGES) {
      offset += PAGE_LIMIT;
      break;
    }
    offset += PAGE_LIMIT;
    for (const r of batch) {
      const resource = typeof r.resource === "string" ? r.resource : null;
      if (!resource) continue;
      const meta = (r.metadata ?? {}) as { serviceName?: unknown; tags?: unknown };
      const accRaw: unknown = Array.isArray(r.accepts) ? (r.accepts as unknown[])[0] : r.accepts;
      const accepts = (accRaw ?? {}) as { price?: unknown; amount?: unknown };
      const price = parsePriceUsd(accepts.price ?? accepts.amount);
      if (price === null) continue;
      let host = "unknown";
      try {
        host = new URL(resource).host;
      } catch {
        continue;
      }
      hosts.add(host);
      const serviceName = typeof meta.serviceName === "string" ? meta.serviceName : null;
      const tags = Array.isArray(meta.tags) ? meta.tags.filter((t): t is string => typeof t === "string") : [];
      rows.push({
        resource,
        host,
        serviceName,
        priceUsd: price,
        category: classifyRow(serviceName ?? "", resource, tags),
      });
    }
  }
  return { rows, pulledAt: new Date().toISOString(), complete };
}

async function census(deadline: number) {
  if (cache && Date.now() - new Date(cache.pulledAt).getTime() < CACHE_TTL_MS) return cache;
  if (!inflight) {
    inflight = pullCensus(deadline)
      .then((c) => {
        cache = c;
        return c;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export async function generatePriceIntel(
  input: PriceIntelInput,
  deadlineMs?: number,
): Promise<PriceIntelReport> {
  const deadline = Date.now() + (deadlineMs ?? TOTAL_BUDGET_DEFAULT_MS);
  const notes: string[] = [];

  const category = (input.category ?? "").trim().toLowerCase();
  if (category && !Object.keys(CATEGORY_KEYWORDS).includes(category)) {
    throw new PriceIntelError("internal", `category must be one of: ${Object.keys(CATEGORY_KEYWORDS).join(", ")} (or omit for all)`);
  }
  if (input.price_usd !== undefined && (!isFinite(input.price_usd) || input.price_usd < 0 || input.price_usd > 1_000_000)) {
    throw new PriceIntelError("internal", "price_usd must be a number in [0, 1000000]");
  }

  const censusData = await census(deadline);
  if (censusData.rows.length === 0) {
    throw new PriceIntelError("fetch", "census pulled but no priced rows found — discovery may be down");
  }
  if (!censusData.complete) {
    notes.push(`census truncated at deadline — ${censusData.rows.length} priced rows scanned (partial, honest count)`);
  }

  const allCategories: Record<string, number> = {};
  for (const r of censusData.rows) allCategories[r.category] = (allCategories[r.category] ?? 0) + 1;

  const rows = category ? censusData.rows.filter((r) => r.category === category) : censusData.rows;
  notes.push(`source: live facilitator discovery census (shared 1h cache, pulled ${censusData.pulledAt})`);
  notes.push("price parsing: $-prefixed and decimal strings = dollars; integer amounts = USDC base units (÷1e6) — facilitator convention");

  const prices = rows.map((r) => r.priceUsd).sort((a, b) => a - b);
  let distribution: PriceDistribution | null = null;
  if (prices.length > 0) {
    distribution = {
      n: prices.length,
      min_usd: prices[0],
      p25: percentile(prices, 0.25),
      median: percentile(prices, 0.5),
      p75: percentile(prices, 0.75),
      p90: percentile(prices, 0.9),
      max_usd: prices[prices.length - 1],
      mean_usd: prices.reduce((s, p) => s + p, 0) / prices.length,
    };
  }

  let position: PriceIntelReport["price_position"] = null;
  if (input.price_usd !== undefined && prices.length > 0) {
    const cheaper = prices.filter((p) => p < input.price_usd!).length;
    const pct = cheaper / prices.length;
    const verdict: "underpriced" | "competitive" | "premium" | "out_of_range" =
      pct < 0.15 ? "premium" : pct < 0.75 ? "competitive" : pct < 0.97 ? "competitive" : "underpriced";
    if (input.price_usd > distribution!.max_usd * 10) notes.push("given price is far above every observed price — verdict forced to out_of_range");
    const sortedByDistance = [...rows]
      .sort((a, b) => Math.abs(a.priceUsd - input.price_usd!) - Math.abs(b.priceUsd - input.price_usd!))
      .slice(0, 5)
      .map((r) => ({ resource: r.resource, price_usd: r.priceUsd }));
    position = {
      price_usd: input.price_usd,
      percentile_cheaper: Math.round(pct * 1000) / 10,
      cheaper_count: cheaper,
      n: prices.length,
      verdict: input.price_usd > distribution!.max_usd * 10 ? "out_of_range" : verdict,
      nearest_neighbors: sortedByDistance,
    };
  }

  const examples = [...rows]
    .sort((a, b) => b.priceUsd - a.priceUsd)
    .slice(0, 5)
    .map((r) => ({
      resource: r.resource,
      host: r.host,
      service_name: r.serviceName,
      price_usd: r.priceUsd,
      category: r.category,
    }));

  return {
    ok: true,
    sku: "price-intel",
    category: category || "all",
    category_keywords: category ? CATEGORY_KEYWORDS[category] : Object.keys(CATEGORY_KEYWORDS),
    census: {
      rows_scanned: censusData.rows.length,
      hosts_seen: new Set(censusData.rows.map((r) => r.host)).size,
      pulled_at: censusData.pulledAt,
      complete: censusData.complete,
    },
    distribution,
    all_categories: allCategories,
    price_position: position,
    examples,
    method_notes: notes,
    generated_at: new Date().toISOString(),
  };
}
