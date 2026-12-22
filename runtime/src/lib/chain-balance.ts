/**
 * Live multi-chain native-balance lookup via public keyless APIs.
 * Shared by the x402-protected seller route (src/app/api/x402/wallet-balance) and
 * by mission verification scripts. Same honest data source as
 * mission/scripts/check-wallets.ts — nothing cached, nothing simulated.
 */

export const CHAINS = ["btc", "eth", "base", "sol", "tron", "ronin"] as const;
export type Chain = (typeof CHAINS)[number];

const EVM_RPCS: Record<string, { rpc: string; symbol: string; decimals: number }> = {
  eth: { rpc: "https://ethereum-rpc.publicnode.com", symbol: "ETH", decimals: 18 },
  base: { rpc: "https://base-rpc.publicnode.com", symbol: "ETH", decimals: 18 },
  ronin: { rpc: "https://api.roninchain.com/rpc", symbol: "RON", decimals: 18 },
};

export function isValidAddress(chain: Chain, address: string): boolean {
  switch (chain) {
    case "btc":
      return /^(bc1[a-z0-9]{20,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address);
    case "eth":
    case "base":
    case "ronin":
      return /^0x[a-fA-F0-9]{40}$/.test(address.replace(/^ronin:/, "0x"));
    case "sol":
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
    case "tron":
      return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  }
}

async function jfetch(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
  return res.json();
}

export async function getBalance(
  chain: Chain,
  address: string,
): Promise<{ balance: string; raw: string }> {
  switch (chain) {
    case "btc": {
      // blockstream.info primary (mempool.space timed out intermittently 2026-09-12)
      const d = (await jfetch(`https://blockstream.info/api/address/${address}`)) as {
        chain_stats: { funded_txo_sum: number; spent_txo_sum: number };
        mempool_stats: { funded_txo_sum: number; spent_txo_sum: number };
      };
      const sats =
        d.chain_stats.funded_txo_sum -
        d.chain_stats.spent_txo_sum +
        d.mempool_stats.funded_txo_sum -
        d.mempool_stats.spent_txo_sum;
      return { balance: `${sats / 1e8} BTC`, raw: String(sats) };
    }
    case "eth":
    case "base":
    case "ronin": {
      const conf = EVM_RPCS[chain];
      const hexAddr = chain === "ronin" ? address.replace(/^ronin:/, "0x") : address;
      const d = (await jfetch(conf.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getBalance",
          params: [hexAddr, "latest"],
        }),
      })) as { result?: string };
      const wei = BigInt(d.result ?? 0);
      return {
        balance: `${Number(wei) / 10 ** conf.decimals} ${conf.symbol}`,
        raw: wei.toString(),
      };
    }
    case "sol": {
      const d = (await jfetch("https://api.mainnet-beta.solana.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getBalance",
          params: [address],
        }),
      })) as { result?: { value?: number } };
      const lamports = d.result?.value ?? 0;
      return { balance: `${lamports / 1e9} SOL`, raw: String(lamports) };
    }
    case "tron": {
      const d = (await jfetch(`https://api.trongrid.io/v1/accounts/${address}`)) as {
        data?: Array<{ balance?: number }>;
      };
      const sun = Number(d.data?.[0]?.balance ?? 0);
      return { balance: `${sun / 1e6} TRX`, raw: String(sun) };
    }
  }
}
