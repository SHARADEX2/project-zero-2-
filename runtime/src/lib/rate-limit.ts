/**
 * Minimal in-memory rate limiting for x402-paid routes (single Next.js server
 * instance — no external store needed, zero cost).
 *
 * Two primitives:
 *  - slidingWindow(key, limit, windowMs): per-key request pacing.
 *  - global slot guard: caps concurrent generations to protect the sandbox and
 *    the free platform SDK quotas.
 *
 * Deliberately simple: Map + timestamps, cleaned lazily on each check.
 */

const buckets = new Map<string, number[]>();
const MAX_BUCKETS = 10_000;

/** Sliding-window rate check. Returns ok=false when the limit would be exceeded. */
export function slidingWindow(
  key: string,
  limit: number,
  windowMs: number,
): { ok: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  if (buckets.size > MAX_BUCKETS) buckets.clear(); // crude memory guard

  const stamp = key + ":" + windowMs;
  const arr = (buckets.get(stamp) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
    buckets.set(stamp, arr);
    return { ok: false, retryAfterSeconds };
  }
  arr.push(now);
  buckets.set(stamp, arr);
  return { ok: true, retryAfterSeconds: 0 };
}

let activeSlots = 0;

/** Try to acquire one of the global concurrent-generation slots. */
export function tryAcquireSlot(max = 2): boolean {
  if (activeSlots >= max) return false;
  activeSlots += 1;
  return true;
}

/** Release a slot acquired with tryAcquireSlot. */
export function releaseSlot(): void {
  activeSlots = Math.max(0, activeSlots - 1);
}

/**
 * Named slot guard (deep-dossier, 2026-11-22): lets a premium long-running SKU
 * cap ITS OWN concurrency independently of the shared generation slots (e.g.
 * at most 1 dossier at a time) while still acquiring a shared slot so the free
 * platform SDK quotas and the sandbox are protected across all engines.
 */
const namedActive = new Map<string, number>();

export function tryAcquireNamedSlot(name: string, max = 1): boolean {
  const cur = namedActive.get(name) ?? 0;
  if (cur >= max) return false;
  namedActive.set(name, cur + 1);
  return true;
}

export function releaseNamedSlot(name: string): void {
  const cur = namedActive.get(name) ?? 0;
  namedActive.set(name, Math.max(0, cur - 1));
}

/** Best-effort client IP for per-IP limiting (proxy chain appends real IP last). */
export function clientIpFrom(headers: Headers): string {
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    // Caddy sets X-Forwarded-For {remote_host}; the leftmost entry is the most
    // external hop we can see in this deployment.
    return parts[0] || "unknown";
  }
  return headers.get("x-real-ip") ?? "unknown";
}
