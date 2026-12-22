/**
 * x402-protected API: Multi-chain wallet balance lookup (OPP-014 seller prototype).
 *
 * GET /api/x402/wallet-balance?chain=<btc|eth|base|sol|tron|ronin>&address=<addr>
 *
 * AI agents discover this endpoint through the x402 Bazaar discovery layer and pay
 * USDC per call via the HTTP 402 flow. Without a valid payment header the middleware
 * returns 402 + PAYMENT-REQUIRED (standard x402 handshake). Settlement happens ONLY
 * after this handler returns a success status, so malformed requests are never charged.
 *
 * All data is fetched live from public keyless chain APIs — nothing cached, nothing
 * simulated. This is the same honest data source mission/scripts/check-wallets.ts uses.
 *
 * STATUS: 402 handshake verified through the PUBLIC preview URL (owner-verified
 * 2026-09-18; re-verified in-session). Kept as the $0.001 handshake-test vehicle —
 * the revenue thesis is the Research Brief API. Earnings remain $0 until a real
 * mainnet settlement txid exists. See mission/pipeline.json OPP-014.
 */
import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import { declareDiscoveryExtension } from "@x402/extensions";
import {
  X402_PAYTO,
  X402_PRICE,
  X402_PUBLIC_BASE,
  X402_TRACK_RECORD,
  resourceServer,
  x402Accepts,
} from "@/lib/x402-server";
import { CHAINS, type Chain, getBalance, isValidAddress } from "@/lib/chain-balance";
import { countedX402 } from "@/lib/challenge-metrics";

export const dynamic = "force-dynamic";

async function handler(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const chain = (searchParams.get("chain") ?? "").toLowerCase() as Chain;
  const address = (searchParams.get("address") ?? "").trim();

  if (!CHAINS.includes(chain)) {
    return NextResponse.json(
      { error: "invalid chain", supported: CHAINS },
      { status: 400 },
    );
  }
  if (!address || !isValidAddress(chain, address)) {
    return NextResponse.json(
      { error: "invalid or missing address for chain", chain },
      { status: 400 },
    );
  }

  try {
    const result = await getBalance(chain, address);
    return NextResponse.json({
      chain,
      address,
      ok: true,
      ...result,
      checked_at: new Date().toISOString(),
    });
  } catch (e) {
    // Upstream failure must not look like a paid success — report honestly (502 = no
    // useful answer; withX402 only settles on <400, so the buyer is never charged).
    return NextResponse.json(
      { chain, address, ok: false, error: String(e instanceof Error ? e.message : e), checked_at: new Date().toISOString() },
      { status: 502 },
    );
  }
}

/**
 * Bazaar discovery config. The SDK's public input type omits `method` (it is
 * re-associated per HTTP branch internally) but the runtime accepts and needs
 * it — passing via a const + targeted cast keeps the runtime object identical.
 */
const wbDiscovery = {
  method: "GET",
  input: {
    chain: "sol",
    address: "2emXSLoziaB5wdC8y48ovbu41agh9PzR5ro8o7kRDUvM",
  },
  inputSchema: {
    type: "object",
    properties: {
      chain: { type: "string", enum: ["btc", "eth", "base", "sol", "tron", "ronin"] },
      address: { type: "string" },
    },
    required: ["chain", "address"],
  },
  output: {
    example: {
      chain: "solana",
      address: "2emXSLoziaB5wdC8y48ovbu41agh9PzR5ro8o7kRDUvM",
      ok: true,
      balance: "0 SOL",
      raw: "0",
      checked_at: "2026-09-12T02:00:00.000Z",
    },
  },
} as Parameters<typeof declareDiscoveryExtension>[0];

export const GET = countedX402(
  "wallet-balance",
  withX402(
  handler,
  {
    // Keyed by path so Bazaar discovery catalogs the exact resource URL.
    "/api/x402/wallet-balance": {
      accepts: x402Accepts(X402_PRICE),
      // Pin the PUBLIC resource URL — the reverse proxy otherwise makes the
      // challenge advertise the internal http://localhost:3000 origin.
      resource: `${X402_PUBLIC_BASE}/api/x402/wallet-balance`,
      serviceName: "Live wallet balance check for any address on BTC ETH BASE SOL TRON RONIN",
      tags: ["crypto", "wallet-balance", "balance", "check", "rpc", "chains", "bitcoin", "ethereum", "base", "solana", "tron", "ronin", "address", "live"],
      description:
        "Live native-asset wallet balance lookup across 6 chains (Bitcoin, Ethereum, Base, Solana, TRON, Ronin) via public RPCs. One call returns the current balance as JSON. No API key, no signup — x402 per-call payment only.",
      mimeType: "application/json",
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "payment_required",
          service: "wallet-balance",
          price: X402_PRICE,
          how_to_pay:
            "Send an x402 v2 exact payment per the Payment-Required header (see https://x402.org). Input: GET query params chain=<btc|eth|base|sol|tron|ronin>&address=<addr>.",
          track_record: X402_TRACK_RECORD,
        },
      }),
      extensions: declareDiscoveryExtension(wbDiscovery),
    },
  },
  resourceServer,
  ),
);
