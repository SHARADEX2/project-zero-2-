/**
 * Engine: Settlement Certificate (SKU SB-06 — controller-side build 2026-12-16 s407
 * per owner directive "now build 4 SKUs for next targets, build them with top quality".
 * Segment: marketplaces + dispute workflows — internet-court, PayAPI, Ontario, vaaya,
 * agentcash. Also directly useful to any buyer/agent needing a payment receipt.)
 *
 * The repetitive labor this sells: marketplaces and buyers manually open block
 * explorers to verify an x402 settlement before resolving a dispute, issuing a
 * refund, or closing a ticket. This SKU turns a txid into a machine-readable
 * certificate: receipt status, USDC Transfer decode (from/to/amount), block time,
 * explorer link, and match verdicts against an expected payTo/amount.
 *
 * On-chain discipline mirrors mission/scripts conventions: canonical 64-char
 * Transfer topic0 (a 62-char truncated constant silently invalidates getLogs —
 * recorded in THE BOOK §6), receipt status 0x1 = settled, USDC 6 decimals.
 */
export interface SettlementCertInput {
  txid: string;
  expected?: { pay_to?: string; amount_usd?: number };
}

export interface CertTransfer {
  contract: string;
  from: string;
  to: string;
  amount_usdc: number;
  is_usdc: boolean;
}

export interface SettlementCertCheck {
  code: string;
  ok: boolean;
  detail: string;
}

export interface SettlementCertificate {
  txid: string;
  verified: boolean;
  settled: boolean;
  block_number: number | null;
  block_time_iso: string | null;
  confirmations: number | null;
  transfers: CertTransfer[];
  primary_transfer: CertTransfer | null;
  gas_used: string | null;
  explorer_url: string;
  match: { pay_to_match: boolean | null; amount_match: boolean | null };
  checks: SettlementCertCheck[];
  generated_at: string;
}

export class SettlementCertError extends Error {
  constructor(
    public stage: "rpc" | "not_found" | "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "SettlementCertError";
  }
}

const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** Canonical ERC-20 Transfer topic0 (64-char — see THE BOOK §6 truncation lesson). */
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TXID_RE = /^0x[0-9a-fA-F]{64}$/;
const RPC_TIMEOUT_MS = 12_000;

async function rpc<T>(method: string, params: unknown[], deadline: number): Promise<T> {
  let lastErr: unknown;
  for (const rpcUrl of RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(1, Math.min(RPC_TIMEOUT_MS, deadline - Date.now())));
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "x402-settlement-certificate/1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { result?: T; error?: { message: string } };
      if (json.error) throw new Error(json.error.message);
      return json.result as T;
    } catch (e) {
      lastErr = e;
      if (Date.now() > deadline) break;
    }
  }
  throw new SettlementCertError("rpc", `all RPC endpoints failed: ${String(lastErr)}`);
}

interface RpcLog {
  address: string;
  topics: string[];
  data: string;
}

interface RpcReceipt {
  status: string | null;
  blockNumber: string | null;
  gasUsed: string | null;
  logs: RpcLog[];
}

function decodeTransfers(receipt: RpcReceipt): CertTransfer[] {
  const out: CertTransfer[] = [];
  for (const log of receipt.logs ?? []) {
    if (!log.topics || log.topics.length < 3) continue;
    if (log.topics[0]?.toLowerCase() !== TOPIC_TRANSFER) continue;
    const contract = log.address?.toLowerCase() ?? "";
    if (contract !== USDC_BASE) continue;
    try {
      const from = "0x" + log.topics[1].slice(26);
      const to = "0x" + log.topics[2].slice(26);
      const amount = Number(BigInt(log.data)) / 1_000_000;
      out.push({
        contract: log.address,
        from,
        to,
        amount_usdc: Number(amount),
        is_usdc: true,
      });
    } catch {
      // malformed log — skip
    }
  }
  return out;
}

export async function generateSettlementCertificate(
  input: SettlementCertInput,
  deadline: number,
): Promise<SettlementCertificate> {
  const txid = input.txid.trim();
  if (!TXID_RE.test(txid)) {
    throw new SettlementCertError("internal", "txid must be a 32-byte 0x-prefixed hex transaction hash");
  }

  const receipt = await rpc<RpcReceipt | null>("eth_getTransactionReceipt", [txid], deadline);
  if (!receipt) {
    throw new SettlementCertError("not_found", "transaction not found on Base — wrong network or not yet mined");
  }

  const checks: SettlementCertCheck[] = [];
  const settled = receipt.status === "0x1";
  checks.push({
    code: "RECEIPT_STATUS",
    ok: settled,
    detail: settled ? "status 0x1 — transaction succeeded on Base" : `status ${receipt.status ?? "0x0"} — transaction reverted (nothing settled)`,
  });

  const transfers = decodeTransfers(receipt);
  checks.push({
    code: "USDC_TRANSFERS",
    ok: transfers.length > 0,
    detail: transfers.length > 0
      ? `${transfers.length} USDC transfer(s) decoded`
      : "no USDC (0x8335…2913) Transfer logs in this receipt — funds may have moved via another asset or contract",
  });

  let blockTimeIso: string | null = null;
  let blockNumber: number | null = null;
  if (receipt.blockNumber) {
    blockNumber = Number(receipt.blockNumber);
    try {
      const block = await rpc<{ timestamp: string }>("eth_getBlockByNumber", [receipt.blockNumber, false], deadline);
      blockTimeIso = new Date(Number(block.timestamp) * 1000).toISOString();
      checks.push({ code: "BLOCK_TIME", ok: true, detail: `block ${blockNumber} at ${blockTimeIso}` });
    } catch {
      checks.push({ code: "BLOCK_TIME", ok: false, detail: `block ${blockNumber} found but timestamp lookup failed` });
    }
  }

  let confirmations: number | null = null;
  try {
    // eth_blockNumber result is a plain hex string, not an object.
    const latest = await rpc<unknown>("eth_blockNumber", [], deadline);
    if (blockNumber) confirmations = Number(typeof latest === "string" ? latest : (latest as { number?: string })?.number) - blockNumber;
    checks.push({ code: "CONFIRMATIONS", ok: true, detail: `${confirmations ?? 0} confirmations at scan time` });
  } catch {
    checks.push({ code: "CONFIRMATIONS", ok: false, detail: "latest-block lookup failed" });
  }

  // Expected-value matching (the dispute workflow's core question).
  const expectedTo = input.expected?.pay_to?.toLowerCase();
  const primary = transfers.find((t) => expectedTo && t.to.toLowerCase() === expectedTo) ?? transfers[0] ?? null;
  const payToMatch = expectedTo ? transfers.some((t) => t.to.toLowerCase() === expectedTo) : null;
  const amountMatch =
    input.expected?.amount_usd !== undefined && primary
      ? Math.abs(primary.amount_usdc - input.expected.amount_usd) < 0.000001
      : null;
  if (payToMatch !== null) {
    checks.push({
      code: "PAYTO_MATCH",
      ok: payToMatch,
      detail: payToMatch
        ? `a USDC transfer reaches expected payTo ${input.expected?.pay_to}`
        : `no USDC transfer reaches expected payTo ${input.expected?.pay_to}`,
    });
  }
  if (amountMatch !== null) {
    checks.push({
      code: "AMOUNT_MATCH",
      ok: amountMatch,
      detail: amountMatch
        ? `settled amount matches expected ${input.expected?.amount_usd} USDC`
        : `settled ${primary?.amount_usdc ?? "?"} USDC ≠ expected ${input.expected?.amount_usd} USDC`,
    });
  }

  const verified = settled && transfers.length > 0;
  return {
    txid,
    verified,
    settled,
    block_number: blockNumber,
    block_time_iso: blockTimeIso,
    confirmations,
    transfers,
    primary_transfer: primary,
    gas_used: receipt.gasUsed ?? null,
    explorer_url: `https://basescan.org/tx/${txid}`,
    match: { pay_to_match: payToMatch, amount_match: amountMatch },
    checks,
    generated_at: new Date().toISOString(),
  };
}
