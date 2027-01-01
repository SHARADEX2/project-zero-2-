#!/usr/bin/env node
/**
 * Catalog storefront (human UI + custom-SKU requests): https://toll-402-obcm.zai-ai.site/
 * Custom SKU request intake (free): POST https://x402-api-psi.vercel.app/api/x402/sku-request
 * Four promises: quality product at low price · custom SKU requests · assurability (failed calls never charged) · compatibility (any x402 client)
 * Project Zero x402 — paying agent client on a Coinbase Developer Platform (CDP)
 * server wallet: the canonical x402 buyer stack, no raw private keys in your process.
 *
 * Pattern from the official CDP x402 buyer quickstart:
 *   https://docs.cdp.coinbase.com/x402/buyer/quickstart
 * (see also coinbase/cdp-sdk -> examples/typescript/x402/clients/payForApi.ts)
 *
 * Install: npm install @coinbase/cdp-sdk @x402/fetch
 * Env:     CDP_API_KEY (create an API key in the Coinbase Developer Platform
 *          portal — the SDK reads it from the environment)
 * Fund:    the printed wallet address with USDC on Base mainnet (eip155:8453)
 *           (the challenge also accepts Arbitrum One / Polygon / Avalanche USDC;
 *            this example pays on the primary Base rail)
 *
 * Omitting the `environment` option targets Base MAINNET — exactly the network
 * this catalog charges on ("development" would switch to Base testnet).
 */
import { CdpX402Client } from "@coinbase/cdp-sdk/x402";
import { wrapFetchWithPayment } from "@x402/fetch";

const BASE = "https://x402-api-h11q.zai-ai.site";

// No `environment` = Base mainnet (eip155:8453).
const client = new CdpX402Client({});

// The wallet is CDP-managed; print the address so you know what to fund.
const { evmAddress } = await client.getAddresses();
console.log(`Paying from ${evmAddress} — fund it with USDC on Base mainnet.`);

const fetchWithPayment = wrapFetchWithPayment(globalThis.fetch, client);

// 1) Cheapest paid SKU — $0.001 wallet balance lookup (GET). Smoke-test lane.
const bal = await fetchWithPayment(
  `${BASE}/api/x402/wallet-balance?chain=eth&address=0x0000000000000000000000000000000000000000`
);
console.log("wallet-balance:", bal.status, (await bal.text()).slice(0, 200));

// 2) The workhorse — $0.01 cited quick brief (POST).
const res = await fetchWithPayment(`${BASE}/api/x402/quick-brief`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ topic: "What changed in the Base ecosystem this week?" }),
});
const data = await res.json();
console.log("quick-brief answer:", data.answer);
console.log("sources:", (data.sources ?? []).map((s) => s.url));

// 3) Flagship — $0.05 Research Pass: cited answer + independent fact-check
//    + ranked source list in ONE call, ONE on-chain receipt.
const pass = await fetchWithPayment(`${BASE}/api/x402/research-pass`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ topic: "State of agentic payments on Base" }),
});
const passData = await pass.json();
console.log("research-pass answer:", passData.quick_brief?.answer);
console.log("fact-check verdict:", passData.fact_check?.verdict);
console.log("sources ranked:", passData.source_list?.count);

// Settlement receipt (Base mainnet USDC transfer to payTo) — decode the header:
const paymentResponse = pass.headers.get("PAYMENT-RESPONSE");
if (paymentResponse) {
  const { decodePaymentResponseHeader } = await import("@x402/fetch");
  console.log("settled:", decodePaymentResponseHeader(paymentResponse));
}
