/**
 * GET /api/x402/metrics — public funnel telemetry (free, no payment).
 *
 * Owner-approved research-report §6.3 (NA-172): the mission's north-star moved
 * from marketplace "finds" (impressions) to served 402 challenges (leading)
 * and paid 200s (lagging). This endpoint publishes the per-SKU counters so
 * anyone — owner, buyer, or marketplace — can see real demand-side activity
 * on this origin. Counts only; zero secrets; zero payment data.
 */
import { NextResponse } from "next/server";
import { challengeSnapshot } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(): NextResponse {
  return NextResponse.json(challengeSnapshot(), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
