/**
 * Funnel instrumentation (owner-approved research-report §6.3, NA-172).
 *
 * North-star metric change: marketplace "finds" are impressions — the leading
 * indicator of real demand is SERVED 402 CHALLENGES (an unauthenticated call
 * that received a Payment-Required = an agent that actually dialed the SKU),
 * and the lagging indicator is PAID 200s. This module counts both per SKU.
 *
 * Counter wrapper: routes wrap their withX402 handler with countedX402(sku, h);
 * the wrapper inspects the RESPONSE STATUS ONLY (402 = challenge served,
 * 200 = paid success) — it never touches bodies, headers or payment data.
 *
 * Persistence: best-effort JSONL append per event to mission/data (engine-side
 * workspace persists across recycles; the beacon strips mission/ on deploy, so
 * counters report "since instance start" for absolute truth and the JSONL is
 * the durable log). The public metrics endpoint reads the in-memory counters;
 * nothing sensitive is ever stored (sku + timestamp + status class only).
 */
import fs from "node:fs";
import path from "node:path";
import type { NextRequest, NextResponse } from "next/server";

interface FunnelCounters {
  challenges: Map<string, number>;
  paid: Map<string, number>;
  since: string;
}

const counters: FunnelCounters = {
  challenges: new Map(),
  paid: new Map(),
  since: new Date().toISOString(),
};

function metricsDir(): string | null {
  const d = process.env.X402_METRICS_DIR ?? path.join(process.cwd(), "mission", "data");
  try {
    fs.mkdirSync(d, { recursive: true });
    return d;
  } catch {
    return null;
  }
}

/** Append one event line; never throws, never blocks the paid path. */
function appendEvent(sku: string, kind: "challenge" | "paid"): void {
  try {
    const dir = metricsDir();
    if (!dir) return;
    const line =
      JSON.stringify({ sku, kind, at: new Date().toISOString() }) + "\n";
    fs.appendFileSync(path.join(dir, "challenge-events.jsonl"), line);
  } catch {
    /* best-effort only */
  }
}

export function recordChallenge(sku: string): void {
  counters.challenges.set(sku, (counters.challenges.get(sku) ?? 0) + 1);
  appendEvent(sku, "challenge");
}

export function recordPaid(sku: string): void {
  counters.paid.set(sku, (counters.paid.get(sku) ?? 0) + 1);
  appendEvent(sku, "paid");
}

/** Public snapshot for GET /api/x402/metrics (counts only — zero secrets). */
export function challengeSnapshot() {
  const perSku: Array<{ sku: string; challenges_402_served: number; paid_200_responses: number }> = [];
  const skus = new Set([...counters.challenges.keys(), ...counters.paid.keys()]);
  for (const sku of [...skus].sort()) {
    perSku.push({
      sku,
      challenges_402_served: counters.challenges.get(sku) ?? 0,
      paid_200_responses: counters.paid.get(sku) ?? 0,
    });
  }
  return {
    ok: true as const,
    metric: "x402 funnel: served 402 challenges (leading) and paid 200 responses (lagging), per SKU",
    since_instance_start: counters.since,
    note:
      "Counts since this engine instance started; durable event log at mission/data/challenge-events.jsonl (engine side). A served 402 is an agent that dialed the SKU — the demand signal the marketplace digests cannot give.",
    per_sku: perSku,
    totals: {
      challenges_402_served: [...counters.challenges.values()].reduce((a, b) => a + b, 0),
      paid_200_responses: [...counters.paid.values()].reduce((a, b) => a + b, 0),
    },
  };
}

/**
 * Wrap an exported x402 route handler to count served challenges (402) and
 * paid successes (200). Status-class inspection only; never re-throws.
 */
export function countedX402(
  sku: string,
  handler: (req: NextRequest) => Promise<NextResponse>,
): (req: NextRequest) => Promise<NextResponse> {
  return async (req: NextRequest): Promise<NextResponse> => {
    const res = await handler(req);
    try {
      if (res && typeof res.status === "number") {
        if (res.status === 402) recordChallenge(sku);
        else if (res.status === 200) recordPaid(sku);
      }
    } catch {
      /* instrumentation must never break the route */
    }
    return res;
  };
}
