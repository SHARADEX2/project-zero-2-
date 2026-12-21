/**
 * Stub route factory for AI-plane SKUs on the always-on host (s424).
 *
 * Serves the REAL x402 payment challenge around the clock (facilitator-verified,
 * owner payTo, all live rails). When a paid call arrives, the engine cannot run
 * here yet (AI plane activation or engine migration pending) so the handler
 * returns an honest 503 — and because settlement only happens after a successful
 * response (settle-after-success), the buyer is NEVER charged for it. The 503
 * body points to the engine's current home on the operator's primary origin.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import {
  X402_PUBLIC_BASE,
  resourceServer,
  x402Accepts,
} from "@/lib/x402-server";
import { countedX402 } from "@/lib/challenge-metrics";
import { SKU_TABLE } from "@/lib/sku-table";

export function makeStubRoute(skuId: string) {
  const meta = SKU_TABLE[skuId];
  if (!meta) throw new Error(`unknown sku: ${skuId}`);

  const handler = async (_request: NextRequest): Promise<NextResponse> =>
    NextResponse.json(
      {
        error: "engine_not_on_host",
        sku: skuId,
        detail:
          "This SKU's engine is not yet running on this always-on host. You were NOT charged — settlement only happens after a successful engine result (settle-after-success).",
        engine_home: `https://x402-api-h11q.zai-ai.site/api/x402/${skuId}`,
        retry_here_after: "engine activation on this host is in progress",
      },
      { status: 503, headers: { "Retry-After": "3600" } }
    );

  const config = {
    [`/api/x402/${skuId}`]: {
      accepts: x402Accepts(meta.price),
      resource: `${X402_PUBLIC_BASE}/api/x402/${skuId}`,
      serviceName: meta.service,
      tags: [skuId, "x402", "pay-per-call"],
      description: `${meta.desc} Payment challenge is served 24/7 on this host; engine activation here is in progress — paid calls are never charged when the engine cannot run.`,
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: skuId,
          price: meta.price,
          how_to_pay: `Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: ${meta.method} /api/x402/${skuId}.`,
        },
      }),
    },
  };

  const wrapped = withX402(handler, config, resourceServer);
  return {
    GET: countedX402(skuId, wrapped),
    POST: countedX402(skuId, wrapped),
  };
}
