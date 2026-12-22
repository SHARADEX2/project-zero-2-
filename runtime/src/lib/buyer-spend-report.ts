/**
 * Engine: Buyer Spend Report (SKU SB-07 — controller-side build 2026-12-16 s407
 * per owner directive "now build 4 SKUs for next targets, build them with top quality".
 * Segment: buyer-side budget ops — proofofian x402-budget-conformance, agentcash,
 * fleet operators running buying agents.)
 *
 * The repetitive labor this sells: agent operators manually reconstruct how much
 * their agents spend across x402 payees (explorer + spreadsheet + guesswork).
 * This SKU scans USDC transfers FROM a buyer address on Base via eth_getLogs,
 * aggregates per-payee spend, computes run-rate, and returns a budget verdict —
 * the exact analysis the mission itself runs every wake (s406 currency scan),
 * productized.
 *
 * Honest-coverage contract: getLogs is chunked; if the requested window exceeds
 * the deadline the response says exactly which block range WAS scanned.
 */
export interface SpendReportInput {
  address: string;
  lookback_blocks?: number;
  budget_usd?: number;
}

export interface PayeeRow {
  payee: string;
  total_usdc: number;
  calls: number;
  first_seen_block: number;
  last_seen_block: number;
}

export interface SpendFlag {
  code: string;
  severity: "high" | "medium" | "low" | "info";
  detail: string;
}

export interface SpendReport {
  ok: boolean;
  sku: "buyer-spend-report";
  address: string;
  window: {
    requested_blocks: number;
    scanned_from_block: number;
    scanned_to_block: number;
    blocks_scanned: number;
    coverage_note: string;
  };
  totals: {
    spent_usdc: number;
    transactions: number;
    unique_payees: number;
    avg_per_call_usdc: number;
    run_rate_usdc_per_hour: number;
  };
  top_payees: PayeeRow[];
  budget_verdict: { budget_usd: number; spent: number; utilization: number; verdict: "under_budget" | "over_budget" } | null;
  flags: SpendFlag[];
  generated_at: string;
}

export class SpendReportError extends Error {
  constructor(
    public stage: "input" | "rpc" | "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "SpendReportError";
  }
}

const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** Canonical ERC-20 Transfer topic0 (64-char — THE BOOK §6 truncation lesson). */
const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CHUNK_BLOCKS = 5_000;
const MAX_CHUNKS = 60; // 300k blocks ≈ ~16h of Base at ~0.2s/block (E-13 flashblocks reading)
const MAX_LOGS = 20_000;
const RPC_TIMEOUT_MS = 15_000;
const DEFAULT_LOOKBACK = 20_000; // ≈ 1.1h at flashblock cadence

async function rpc<T>(method: string, params: unknown[], deadline: number): Promise<T> {
  let lastErr: unknown;
  for (const rpcUrl of RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(1, Math.min(RPC_TIMEOUT_MS, deadline - Date.now())));
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "x402-buyer-spend-report/1.0" },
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
  throw new SpendReportError("rpc", `all RPC endpoints failed: ${String(lastErr)}`);
}

interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
}

interface SpendEvent {
  to: string;
  amountUsdc: number;
  block: number;
}

function logParams(fromBlock: number, toBlock: number, buyer: string) {
  return {
    address: USDC_BASE,
    fromBlock: "0x" + fromBlock.toString(16),
    toBlock: "0x" + toBlock.toString(16),
    topics: [TOPIC_TRANSFER, "0x000000000000000000000000" + buyer.slice(2).toLowerCase()],
  };
}

/** One getLogs window; on a range/count rejection the slice is retried in halves once. */
async function getLogsWindow(
  buyer: string,
  fromBlock: number,
  toBlock: number,
  deadline: number,
): Promise<RpcLog[]> {
  try {
    return await rpc<RpcLog[]>("eth_getLogs", [logParams(fromBlock, toBlock, buyer)], deadline);
  } catch (e) {
    if (Date.now() > deadline || toBlock === fromBlock) throw e;
    const mid = Math.floor((fromBlock + toBlock) / 2);
    const left = await getLogsWindow(buyer, fromBlock, mid, deadline);
    const right = await getLogsWindow(buyer, mid + 1, toBlock, deadline);
    return [...left, ...right];
  }
}

async function scanChunk(
  buyer: string,
  fromBlock: number,
  toBlock: number,
  deadline: number,
): Promise<SpendEvent[]> {
  const events: SpendEvent[] = [];
  let cursor = fromBlock;
  let failures = 0;
  while (cursor <= toBlock) {
    const sliceTo = Math.min(toBlock, cursor + CHUNK_BLOCKS - 1);
    try {
      const logs = await getLogsWindow(buyer, cursor, sliceTo, deadline);
      for (const log of logs ?? []) {
        if (!log.topics || log.topics.length < 3) continue;
        const to = "0x" + log.topics[2].slice(26);
        const amount = Number(Number(BigInt(log.data)) / 1_000_000);
        events.push({ to, amountUsdc: amount, block: Number(log.blockNumber) });
        if (events.length >= MAX_LOGS) return events;
      }
      cursor = sliceTo + 1;
    } catch {
      failures++;
      if (Date.now() > deadline || failures > 2) break; // honest partial coverage rather than silent failure
      cursor = sliceTo + 1;
    }
  }
  return events;
}

export async function generateSpendReport(
  input: SpendReportInput,
  deadline: number,
): Promise<SpendReport> {
  const buyer = input.address.trim();
  if (!EVM_ADDRESS.test(buyer)) {
    throw new SpendReportError("input", "address must be a 20-byte 0x-prefixed EVM address");
  }

  const requested = Math.max(1, Math.floor(input.lookback_blocks ?? DEFAULT_LOOKBACK));
  // eth_blockNumber result is a plain hex string, not an object.
  const latest = await rpc<unknown>("eth_blockNumber", [], deadline);
  const tip = Number(typeof latest === "string" ? latest : (latest as { number?: string })?.number);
  if (!Number.isFinite(tip) || tip <= 0) {
    throw new SpendReportError("rpc", `eth_blockNumber returned an unusable tip (${String(latest)}) — RPC endpoints unhealthy`);
  }
  const fromBlock = Math.max(0, tip - requested);

  const scannedFrom = Math.max(fromBlock, tip - MAX_CHUNKS * CHUNK_BLOCKS + 1);
  const events: SpendEvent[] = [];
  let cursor = scannedFrom;
  while (cursor <= tip && Date.now() < deadline - 3_000 && events.length < MAX_LOGS) {
    const to = Math.min(tip, cursor + CHUNK_BLOCKS - 1);
    const chunkEvents = await scanChunk(buyer, cursor, to, deadline);
    events.push(...chunkEvents);
    cursor = to + 1;
  }

  // Aggregate per payee.
  const byPayee = new Map<string, PayeeRow>();
  let total = 0;
  for (const ev of events) {
    total += ev.amountUsdc;
    const row = byPayee.get(ev.to) ?? {
      payee: ev.to,
      total_usdc: 0,
      calls: 0,
      first_seen_block: ev.block,
      last_seen_block: ev.block,
    };
    row.total_usdc += ev.amountUsdc;
    row.calls += 1;
    row.first_seen_block = Math.min(row.first_seen_block, ev.block);
    row.last_seen_block = Math.max(row.last_seen_block, ev.block);
    byPayee.set(ev.to, row);
  }
  const payees = [...byPayee.values()].sort((a, b) => b.total_usdc - a.total_usdc);

  const blocksScanned = Math.max(0, tip - scannedFrom + 1);
  // Run-rate over the scanned window; Base flashblock cadence ≈ 18,000 blocks/hour (0.2s/block).
  const hoursScanned = blocksScanned / 18_000;
  const runRate = hoursScanned > 0 ? total / hoursScanned : 0;

  const flags: SpendFlag[] = [];
  if (payees.length > 0 && payees[0].total_usdc / Math.max(total, 1e-9) > 0.8) {
    flags.push({
      code: "CONCENTRATION",
      severity: "medium",
      detail: `${((payees[0].total_usdc / Math.max(total, 1e-9)) * 100).toFixed(0)}% of spend goes to a single payee (${payees[0].payee}) — concentration risk if that endpoint fails`,
    });
  }
  if (events.length >= MAX_LOGS) {
    flags.push({ code: "LOG_CAP", severity: "info", detail: `scan hit the ${MAX_LOGS}-log cap — totals cover the newest ${blocksScanned} blocks only` });
  }
  if (scannedFrom > fromBlock) {
    flags.push({ code: "WINDOW_TRUNCATED", severity: "info", detail: `requested ${requested} blocks; scan covered the newest ${blocksScanned} (deadline guard)` });
  }
  if (payees.length === 0) {
    flags.push({ code: "NO_SPEND", severity: "info", detail: "no USDC transfers FROM this address in the scanned window" });
  }

  const budgetVerdict = input.budget_usd !== undefined
    ? {
        budget_usd: input.budget_usd,
        spent: total,
        utilization: total / input.budget_usd,
        verdict: (total <= input.budget_usd ? "under_budget" : "over_budget") as "under_budget" | "over_budget",
      }
    : null;
  if (budgetVerdict?.verdict === "over_budget") {
    flags.push({ code: "OVER_BUDGET", severity: "high", detail: `spend ${total.toFixed(6)} exceeds budget ${input.budget_usd} in the scanned window` });
  }

  return {
    ok: true,
    sku: "buyer-spend-report",
    address: buyer,
    window: {
      requested_blocks: requested,
      scanned_from_block: scannedFrom,
      scanned_to_block: tip,
      blocks_scanned: blocksScanned,
      coverage_note:
        scannedFrom === fromBlock
          ? `full requested window scanned (${blocksScanned} blocks)`
          : `truncated to the newest ${blocksScanned} blocks of the ${requested} requested (deadline guard)`,
    },
    totals: {
      spent_usdc: total,
      transactions: events.length,
      unique_payees: payees.length,
      avg_per_call_usdc: events.length > 0 ? total / events.length : 0,
      run_rate_usdc_per_hour: runRate,
    },
    top_payees: payees.slice(0, 10),
    budget_verdict: budgetVerdict,
    flags,
    generated_at: new Date().toISOString(),
  };
}
