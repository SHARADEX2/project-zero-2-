#!/usr/bin/env node
/**
 * Catalog storefront (human UI + custom-SKU requests): https://toll-402-obcm.zai-ai.site/
 * Custom SKU request intake (free): POST https://x402-api-psi.vercel.app/api/x402/sku-request
 * Four promises: quality product at low price · custom SKU requests · assurability (failed calls never charged) · compatibility (any x402 client)
 * Project Zero x402 — minimal paying agent client (official TypeScript SDK).
 *
 * Install:  npm install @x402/fetch @x402/evm viem
 * Run:      PRIVATE_KEY=0x... node examples/agent-client.mjs
 *
 * Any x402-capable client works; this one uses @x402/fetch, which transparently
 * handles the 402 -> sign EIP-3009 -> retry-with-payment loop for you.
 */
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const BASE = "https://x402-api-h11q.zai-ai.site";
const key = process.env.PRIVATE_KEY;
if (!key) {
  console.error("Set PRIVATE_KEY (a Base-funded EOA that holds USDC).");
  process.exit(1);
}

const account = privateKeyToAccount(key);
const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  // The challenge accepts up to 4 payment rails (Base primary, Arbitrum One,
  // Polygon, Avalanche — native USDC on each); this example pays on Base:
  schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }],
});

// Example 1: cheapest paid SKU — $0.001 wallet balance lookup (GET).
const bal = await fetchWithPayment(
  `${BASE}/api/x402/wallet-balance?chain=eth&address=0x0000000000000000000000000000000000000000`
);
console.log("wallet-balance:", bal.status, await bal.text());

// Example 2: the workhorse SKU — $0.01 cited quick brief (POST).
const res = await fetchWithPayment(`${BASE}/api/x402/quick-brief`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ topic: "What changed in the Base ecosystem this week?" }),
});
const data = await res.json();
console.log("quick-brief answer:", data.answer);
console.log("key points:", (data.key_points ?? []).map((k) => k.point));
console.log("sources:", (data.sources ?? []).map((s) => s.url));

// Settlement receipt (Base mainnet USDC transfer to payTo) — decode the header:
const paymentResponse = res.headers.get("PAYMENT-RESPONSE");
if (paymentResponse) {
  const { decodePaymentResponseHeader } = await import("@x402/fetch");
  console.log("settled:", decodePaymentResponseHeader(paymentResponse));
}
