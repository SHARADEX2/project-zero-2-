/**
 * x402 seller configuration (OPP-014) — shared across all x402-protected routes.
 *
 * Protocol: x402 (open, Apache-2.0) — AI agents pay per-call in USDC over HTTP 402.
 * Payouts land directly on the OWNER's EVM wallet (owner-directed 2026-12-11;
 * registry: mission/owner-wallets.json — "all the crypto currency should go here").
 * No private key is ever imported here: the seller side only VERIFIES payments via a
 * facilitator; the buyer signs, the facilitator settles on-chain to `payTo`.
 *
 * MULTI-RAIL (owner directive 2026-12-19: "can you make more payment rails"):
 * - MULTIPLE FACILITATORS: PayAI primary (operates the Bazaar discovery catalog that
 *   indexes our routes) + GoPlausible live fallback (Base mainnet — proven keyless
 *   2026-12-19). First live facilitator per network wins verify/settle; if one is
 *   down at boot the other keeps serving the networks it supports.
 * - MULTIPLE EVM NETWORKS: each advertised rail below settles native USDC straight
 *   to the SAME owner EVM address (EVM addresses are chain-agnostic) — buyers pay
 *   from whichever chain their wallet already holds USDC on (Base / Arbitrum One /
 *   Polygon / Avalanche), no bridging required.
 * - BOOT-TIME GATING: the SDK hard-exits (RouteConfigurationError) if a route
 *   declares a rail no LIVE facilitator supports, so the rail list below is
 *   computed by synchronously probing each facilitator's /supported at module
 *   load and intersecting with the configured candidates. A facilitator that is
 *   down at boot simply drops its exclusive rails (e.g. PayAI down + GoPlausible
 *   up => Base-only challenges served via GoPlausible) instead of 500ing every
 *   route — this is what repaired the total NA-193 outage.
 */
import { execSync } from "node:child_process";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { Network } from "@x402/core/types";

/**
 * Owner receiving wallet — ALL x402 settlements land here (owner-directed 2026-12-11).
 * The legacy mission burner 0x4056...44Cc (0.802 USDC, key lost in the 12-10 recycle)
 * remains watch-only in mission/scripts/check-wallets.ts until its key is restored.
 */
export const X402_PAYTO = "0xd6DFE6b54bF3dBC919Fde57009452fe6bbb0D997";

/**
 * Facilitator pool — PRIMARY FIRST (for each network, the first LIVE facilitator in
 * this order handles verify/settle). PayAI is primary because settlements through it
 * keep our routes indexed in its public Bazaar discovery catalog (/discovery/resources);
 * GoPlausible is the keyless live fallback (Base mainnet + Solana mainnet, verified
 * live 2026-12-19 via its /supported endpoint).
 *
 * Back-compat: a legacy X402_FACILITATOR_URL env override pins a SINGLE facilitator
 * (old behavior). X402_FACILITATOR_URLS (comma-separated) overrides the pool.
 */
const RAW_FACILITATORS =
  process.env.X402_FACILITATOR_URLS ??
  process.env.X402_FACILITATOR_URL ??
  "https://facilitator.payai.network,https://facilitator.goplausible.xyz";
export const X402_FACILITATOR_URLS: string[] = RAW_FACILITATORS.split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);
/** Legacy single-facilitator export (first pool entry) — catalog surfaces display it. */
export const X402_FACILITATOR_URL = X402_FACILITATOR_URLS[0];

/**
 * Candidate EVM rails (CAIP-2), configured order = advertised order, Base first so
 * directory/bazaar crawlers built against the original rail keep matching
 * accepts[0]. Every network below settles NATIVE USDC to the owner EVM payTo:
 *   eip155:8453   Base        USDC 0x8335…2913 (the original rail since 2026-09)
 *   eip155:42161  Arbitrum   USDC 0xaf88…5831 (native USDC)
 *   eip155:137    Polygon     USDC 0x3c49…3359 (native USDC)
 *   eip155:43114  Avalanche  USDC 0xB97E…8a6E (native USDC)
 * All four are covered by the SDK's built-in asset table AND PayAI's mainnet set;
 * GoPlausible additionally backs Base when PayAI is down.
 */
const CANDIDATE_EVM_RAILS: string[] = (
  process.env.X402_NETWORKS ??
  "eip155:8453,eip155:42161,eip155:137,eip155:43114"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export interface X402Rail {
  /** CAIP-2 network id, e.g. "eip155:8453". */
  network: string;
  /** Human label for catalog surfaces. */
  label: string;
  /** Facilitator that backs this rail at boot (probe winner, primary order). */
  source: string;
  /** True when the primary facilitator (PayAI) also backs the rail. */
  primaryBacked: boolean;
}

/**
 * Native USDC contract per rail, exactly as the SDK's built-in asset table
 * resolves it in the live challenge (extracted from the live 402 accepts array
 * 2026-12-19). Exported so discovery surfaces (.well-known/x402, agents.json,
 * catalog mirrors) advertise the same assets the challenge actually charges.
 */
export const RAIL_ASSETS: Record<string, string> = {
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
  "eip155:42161": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // USDC on Arbitrum One
  "eip155:137": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", // USDC on Polygon
  "eip155:43114": "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", // USDC on Avalanche
};

/** Compact one-line rail list for prose surfaces (llms.txt, README, MCP). */
export const RAIL_SUMMARY =
  "USDC on Base (`eip155:8453`, primary), Arbitrum One (`eip155:42161`), Polygon (`eip155:137`), or Avalanche (`eip155:43114`) — same price on every rail; pay from whichever chain your wallet already holds USDC on";

const RAIL_LABELS: Record<string, string> = {
  "eip155:8453": "Base",
  "eip155:42161": "Arbitrum",
  "eip155:137": "Polygon",
  "eip155:43114": "Avalanche",
};

interface SupportedKind {
  x402Version?: number;
  scheme?: string;
  network?: string;
}

/** Raw /supported snapshot (per facilitator) captured by the boot probe. */
type SupportedSnapshot = {
  kinds: SupportedKind[];
  extensions: string[];
  signers: Record<string, string[]>;
};

/**
 * True while Next.js evaluates route modules during `next build`
 * (NEXT_PHASE=phase-production-build) or static export. BUILDS ARE HERMETIC:
 * zero facilitator network I/O at build time. The s420/s424 build-kill class
 * (SDK init getSupported -> live fetch flake -> RouteConfigurationError ->
 * process.exit(1) -> `npm run build` exit 1) and slow-boot windows both
 * disappear when every client serves a static snapshot and the static rail
 * list during the build phase. Runtime boots (server start) keep the live
 * probe behavior below, exactly as before.
 */
const IS_BUILD_PHASE =
  process.env.NEXT_PHASE === "phase-production-build" ||
  process.env.NEXT_PHASE === "phase-export";

/**
 * Synchronous boot probe: fetch each facilitator's /supported and collect the
 * v2-exact EVM networks it names (intersection with configured candidates).
 * Runs exactly once per module evaluation (module cache). The PRIMARY (PayAI)
 * carries this pool's only Arbitrum/Polygon/Avalanche rails and is periodically
 * slow-but-alive (observed 2026-12-19: /supported answering in 5-15s while a
 * 4s probe budget silently dropped 3 of 4 rails to the Base-only fallback), so
 * it gets TWO attempts with a long budget; fallback facilitators get one
 * shorter probe. --connect-timeout bounds the fully-down case so a dead
 * facilitator fails on TCP connect in ~4s, not the full window. A facilitator
 * that never answers is skipped, never fatal. Every SUCCESSFUL fetch is also
 * kept as a snapshot — see ProbeBackedFacilitatorClient for why.
 */
function probeFacilitators(): {
  rails: Map<string, { source: string; primaryBacked: boolean }>;
  snapshots: Map<string, SupportedSnapshot>;
} {
  if (IS_BUILD_PHASE) return { rails: new Map(), snapshots: new Map() };
  const rails = new Map<string, { source: string; primaryBacked: boolean }>();
  const snapshots = new Map<string, SupportedSnapshot>();
  X402_FACILITATOR_URLS.forEach((url, idx) => {
    const attempts = idx === 0 ? 2 : 1; // primary retried once (exclusive rails)
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const out = execSync(
          `curl -sS -m ${idx === 0 ? 10 : 6} --connect-timeout 4 "${url}/supported"`,
          {
            timeout: idx === 0 ? 12000 : 8000,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }
        );
        const supported = JSON.parse(out) as Partial<SupportedSnapshot>;
        // Keep the raw answer for the SDK-side backstop below.
        snapshots.set(url, {
          kinds: supported.kinds ?? [],
          extensions: supported.extensions ?? [],
          signers: supported.signers ?? {},
        });
        for (const kind of supported.kinds ?? []) {
          if (kind?.x402Version !== 2 || kind.scheme !== "exact" || !kind.network) continue;
          if (!kind.network.startsWith("eip155:")) continue; // EVM rails only (stage 1)
          if (!CANDIDATE_EVM_RAILS.includes(kind.network)) continue;
          if (!rails.has(kind.network)) {
            rails.set(kind.network, { source: url, primaryBacked: idx === 0 });
          }
        }
        break; // this facilitator answered — no further attempts needed
      } catch {
        // unreachable/malformed on this attempt — retry if budget remains,
        // otherwise a live facilitator keeps its rails up
      }
    }
  });
  return { rails, snapshots };
}

/**
 * ACTIVE RAILS: configured candidates ∩ live facilitator support, Base first.
 * If EVERY facilitator is unreachable at boot, fall back to the legacy Base-only
 * rail so the SDK surfaces the outage exactly as it did before multi-rail (no new
 * failure mode).
 */
/** Boot probe result (hoisted so the client pool below can use the snapshots). */
const BOOT_PROBE = probeFacilitators();

/**
 * Static /supported snapshot for the PRIMARY facilitator (s424 build-hardening).
 * If PayAI is unreachable at boot, the SDK's init-time getSupported() exhausts
 * its live retries and throws RouteConfigurationError — which the SDK treats
 * as fatal (process.exit(1)) — killing builds and cold starts whenever the
 * facilitator has a slow window (observed s420 on the beacon; 3 Vercel builds
 * failed the same way during s424). Seeding the snapshot keeps init alive;
 * verify/settle still go live per payment, so no stale money paths exist.
 */
const STATIC_PRIMARY_SNAPSHOT: SupportedSnapshot = {
  kinds: CANDIDATE_EVM_RAILS.map((network) => ({ x402Version: 2, scheme: "exact", network })),
  extensions: [],
  signers: {},
};
if (IS_BUILD_PHASE) {
  // Hermetic build: every facilitator gets the static snapshot so the SDK's
  // init-time getSupported() never touches the network during a build.
  X402_FACILITATOR_URLS.forEach((url) => {
    if (!BOOT_PROBE.snapshots.has(url)) {
      BOOT_PROBE.snapshots.set(url, STATIC_PRIMARY_SNAPSHOT);
    }
  });
} else if (X402_FACILITATOR_URLS.length > 0 && !BOOT_PROBE.snapshots.has(X402_FACILITATOR_URLS[0])) {
  BOOT_PROBE.snapshots.set(X402_FACILITATOR_URLS[0], STATIC_PRIMARY_SNAPSHOT);
}

export const X402_RAILS: X402Rail[] = (() => {
  if (IS_BUILD_PHASE) {
    // Hermetic build: advertise the full configured rail set so route-config
    // collection never needs the network. Runtime boots re-evaluate this
    // module with the live probe below.
    return CANDIDATE_EVM_RAILS.map((n) => ({
      network: n,
      label: RAIL_LABELS[n] ?? n,
      source: "build-static",
      primaryBacked: true,
    }));
  }
  const probed = BOOT_PROBE.rails;
  const rails = CANDIDATE_EVM_RAILS.filter((n) => probed.has(n)).map((n) => {
    const hit = probed.get(n)!;
    return { network: n, label: RAIL_LABELS[n] ?? n, source: hit.source, primaryBacked: hit.primaryBacked };
  });
  if (rails.length > 0) {
    // eslint-disable-next-line no-console
    console.log(
      `[x402-server] payment rails active: ${rails.map((r) => `${r.label} (${r.network}) via ${new URL(r.source).host}${r.primaryBacked ? "" : " [fallback]"}`).join("; ")}`
    );
    return rails;
  }
  // eslint-disable-next-line no-console
  console.warn(
    `[x402-server] all facilitators unreachable at boot (${X402_FACILITATOR_URLS.join(", ")}) — serving Base-only rail; SDK init will surface the outage`
  );
  return [{ network: "eip155:8453", label: "Base", source: "fallback-unprobed", primaryBacked: false }];
})();

/**
 * Payment network (CAIP-2) — the PRIMARY rail (accepts[0], Base mainnet). Kept as an
 * export for catalog surfaces and legacy imports; multi-rail routes use
 * {@link x402Accepts} instead. Hardcoded production default since s371: a truncated
 * .env must never silently flip the live storefront to testnet.
 */
export const X402_NETWORK = X402_RAILS[0].network as Network;

/**
 * Build the multi-rail `accepts` array for a route: one payment option per ACTIVE
 * rail, all charging the same USD price (the scheme parses it to that network's
 * native-USDC atomic units) and all settling to the owner payTo. Buyers choose
 * whichever network their wallet already holds USDC on.
 */
export function x402Accepts(price: string) {
  return X402_RAILS.map(({ network }) => ({
    scheme: "exact" as const,
    payTo: X402_PAYTO,
    price,
    network: network as Network,
    maxTimeoutSeconds: 300,
  }));
}

/** Per-call price in USD; converted by the SDK to USDC atomic units (6 decimals). */
export const X402_PRICE = process.env.X402_PRICE ?? "$0.001";

/**
 * Per-SKU catalog prices for /llms.txt. Defaults intentionally mirror the consts
 * inside research-brief/route.ts ($0.05) and quick-brief/route.ts ($0.01) — same
 * env names, same fallback strings — so the public catalog always advertises what
 * the routes actually charge. mainnet-flip.ts writes only network/facilitator envs,
 * so prices are stable across the flip; if a route default ever changes, change it
 * here too (both files' price comments cross-reference this module).
 */
export const X402_RESEARCH_PRICE = process.env.X402_RESEARCH_PRICE ?? "$0.05";
export const X402_QUICK_PRICE = process.env.X402_QUICK_PRICE ?? "$0.01";
export const X402_FACT_PRICE = process.env.X402_FACT_PRICE ?? "$0.02";
/** s352-user-session SKU expansion (owner: "increase to 10 from 4"). */
export const X402_URLDIGEST_PRICE = process.env.X402_URLDIGEST_PRICE ?? "$0.02";
export const X402_DATAEXTRACT_PRICE = process.env.X402_DATAEXTRACT_PRICE ?? "$0.04";
export const X402_QA_PRICE = process.env.X402_QA_PRICE ?? "$0.02";
export const X402_MARKET_PRICE = process.env.X402_MARKET_PRICE ?? "$0.03";
export const X402_IMAGE_PRICE = process.env.X402_IMAGE_PRICE ?? "$0.03";
export const X402_COMPARE_PRICE = process.env.X402_COMPARE_PRICE ?? "$0.05";
/**
 * 11th SKU (owner-directed 2026-11-22): premium Deep Research Dossier tier.
 * Repriced $10.00 -> $1.00 by owner direction 2026-12-10 (was an order of
 * magnitude above comparable offers); $1.00 = multi-angle planning +
 * per-angle searches + 8-14 full sources + two-pass synthesis (per-angle
 * sections, then a cross-cutting final weave) at 20x the $0.05 flagship.
 * Mirrors the default inside deep-dossier/route.ts (same env name, same
 * fallback string) so the public catalog can never drift from the charge.
 */
export const X402_DOSSIER_PRICE = process.env.X402_DOSSIER_PRICE ?? "$1.00";

/**
 * s367-us SKU expansion (owner: "build every potential SKUs right now with top
 * quality"). Eight new SKUs mapped 1:1 onto the demand lanes measured in
 * mission/research/2026-11-22-s366-x402-market-analysis.md:
 *   - search/scrape lane (42-48% of ALL paid x402 calls): web-search, page-read
 *   - actions/media lane: speech-synth, transcribe, image-gen, video-brief
 *   - empty $0.01-0.05 mid-band for ready-to-act answers: risk-passport
 *   - enrichment lane (highest observed willingness to pay, $0.28 anchor):
 *     entity-brief priced just under the anchor at $0.25
 * Each constant mirrors the default inside its route file (same env name, same
 * fallback string) so the public catalog can never drift from the charge.
 */
/**
 * s389+ reprice (owner-approved research-report Table 3): raw web-search moves
 * $0.01 -> $0.005 ($5 per 1,000 calls) to sit between the measured market median
 * ($2.83/1k, r/AI_Agents 13-API measurement) and Perplexity's raw tier ($5/1k) —
 * the old $10/1k was 3.5x median and double Perplexity, off-market for the
 * single highest-volume lane of agentic commerce.
 */
export const X402_WEBSEARCH_PRICE = process.env.X402_WEBSEARCH_PRICE ?? "$0.005";
export const X402_PAGEREAD_PRICE = process.env.X402_PAGEREAD_PRICE ?? "$0.01";
export const X402_SPEECH_PRICE = process.env.X402_SPEECH_PRICE ?? "$0.02";
export const X402_TRANSCRIBE_PRICE = process.env.X402_TRANSCRIBE_PRICE ?? "$0.03";
export const X402_IMAGEGEN_PRICE = process.env.X402_IMAGEGEN_PRICE ?? "$0.05";
export const X402_VIDEOBRIEF_PRICE = process.env.X402_VIDEOBRIEF_PRICE ?? "$0.10";
export const X402_RISKPASSPORT_PRICE = process.env.X402_RISKPASSPORT_PRICE ?? "$0.05";
export const X402_ENTITYBRIEF_PRICE = process.env.X402_ENTITYBRIEF_PRICE ?? "$0.25";

/**
 * s367+ recovered SKUs (2026-12-05 rebuild): url-summary, sentiment-scan,
 * price-check, code-review and source-list were restored from live storage
 * with their x402-server imports, but the matching price constants were never
 * present in this module — which is why the routes 500'd in dev and the
 * production build failed. Defaults follow each route's own engine weight:
 * one-page reads (url-summary, price-check) and the source-list's own
 * documented mid-catalog tier at $0.02; dual-search-plus-reads sentiment at
 * $0.03 (market-pulse band); pure-LLM senior code review at $0.05
 * (compare-brief band). Not yet advertised in /llms.txt — the live 402
 * challenge is authoritative; catalog listing is a next_action.
 */
export const X402_URLSUM_PRICE = process.env.X402_URLSUM_PRICE ?? "$0.02";
export const X402_SENTIMENT_PRICE = process.env.X402_SENTIMENT_PRICE ?? "$0.03";
export const X402_PRICECHECK_PRICE = process.env.X402_PRICECHECK_PRICE ?? "$0.02";
export const X402_CODEREVIEW_PRICE = process.env.X402_CODEREVIEW_PRICE ?? "$0.05";
export const X402_SOURCELIST_PRICE = process.env.X402_SOURCELIST_PRICE ?? "$0.02";

/**
 * s398 Reliability Audit (SKU #26, owner-directed outbound program): up to 3
 * public endpoints audited in one paid call — reachability, first-connection
 * latency, redirects, TLS, optional x402 paywall probe + repair checklist.
 * 3-for-1 bonus by design; $0.02 sits inside the live ops band.
 */
export const X402_RELIABILITY_PRICE = process.env.X402_RELIABILITY_PRICE ?? "$0.02";

/**
 * s389+ Research Pass bundle (owner-approved research-report Table 3): one call,
 * one receipt = quick-brief ($0.01) + fact-check ($0.02) + source-list ($0.02)
 * composed server-side. Same total price as the three SKUs bought separately
 * ($0.05) — the value is one round-trip, one settlement receipt, and a
 * self-verified answer (the fact-check runs on the quick-brief's own answer
 * unless the caller supplies an explicit claim).
 */
export const X402_FLEETAUDIT_PRICE = process.env.X402_FLEETAUDIT_PRICE ?? "$0.05";
export const X402_DIRECTORYHEALTH_PRICE = process.env.X402_DIRECTORYHEALTH_PRICE ?? "$0.05";
export const X402_X402CONFORMANCE_PRICE = process.env.X402_X402CONFORMANCE_PRICE ?? "$0.02";
export const X402_CATALOGSYNC_PRICE = process.env.X402_CATALOGSYNC_PRICE ?? "$0.03";
export const X402_PAYMENTVERIFY_PRICE = process.env.X402_PAYMENTVERIFY_PRICE ?? "$0.02";
export const X402_LISTINGGENERATOR_PRICE = process.env.X402_LISTINGGENERATOR_PRICE ?? "$0.03";
export const X402_FACILITATORHEALTH_PRICE = process.env.X402_FACILITATORHEALTH_PRICE ?? "$0.02";
export const X402_DISCOVERYSEARCH_PRICE = process.env.X402_DISCOVERYSEARCH_PRICE ?? "$0.03";
export const X402_DOMAININTEL_PRICE = process.env.X402_DOMAININTEL_PRICE ?? "$0.03";
export const X402_MARKETFEARGREED_PRICE = process.env.X402_MARKETFEARGREED_PRICE ?? "$0.02";
export const X402_MCPDIRECTORYHEALTH_PRICE = process.env.X402_MCPDIRECTORYHEALTH_PRICE ?? "$0.05";
export const X402_SECFILINGRISK_PRICE = process.env.X402_SECFILINGRISK_PRICE ?? "$0.04";
export const X402_AGENTCARDCHECK_PRICE = process.env.X402_AGENTCARDCHECK_PRICE ?? "$0.03";
export const X402_COUNTERPARTYCHECK_PRICE = process.env.X402_COUNTERPARTYCHECK_PRICE ?? "$0.04";
export const X402_RESEARCHPASS_PRICE = process.env.X402_RESEARCHPASS_PRICE ?? "$0.05";
export const X402_SECSCAN_PRICE = process.env.X402_SECSCAN_PRICE ?? "$0.05";
export const X402_SETCERT_PRICE = process.env.X402_SETCERT_PRICE ?? "$0.03";
export const X402_SPENDREPORT_PRICE = process.env.X402_SPENDREPORT_PRICE ?? "$0.04";
export const X402_PRICEINTEL_PRICE = process.env.X402_PRICEINTEL_PRICE ?? "$0.04";

/**
 * Public base URL of this deployment. The platform preview proxy is the stable,
 * zero-cost public HTTPS endpoint (owner-verified externally 2026-09-18; re-verified
 * in-session: 200 on / and a spec-valid 402 handshake on the x402 routes). Route
 * configs pass `resource: <absolute public URL>` so the x402 challenge advertises the
 * PUBLIC address instead of the internal `http://localhost:3000` the proxy presents.
 */
export const X402_PUBLIC_BASE = (
  process.env.X402_PUBLIC_BASE ??
  "https://x402-api-psi.vercel.app"
).replace(/\/+$/, "");

/**
 * Canonical catalog URL echoed in every paid response (s352 sales-growth
 * measure; re-added 2026-12-05 after the recovery lost it from this module —
 * agent-jobs.ts and the SKU engines import it from here).
 */
export const X402_CATALOG_URL = `${X402_PUBLIC_BASE}/llms.txt`;

/**
 * Verified track record (s366-us, owner directive "be more convincing to every AI").
 * Facts ONLY — every field is on-chain-verifiable; this is the social-proof block the
 * market lacks (cp0x 2026-07: no SLAs/refunds/arbitration exist anywhere in x402; the
 * only authenticity filter buyers have is on-chain evidence). Sources: mission/earnings.json
 * E-006 (quick-brief $0.01, 2026-10-16) + E-007 (research-brief $0.05, 2026-10-20),
 * SAME payer — the mission's first repeat buyer, upgrading tiers 4 days apart.
 * Mirrored into /llms.txt, /agents.json, /.well-known/x402 and every 402 unpaid body.
 * Content-policy safe: descriptive facts, zero instructions (CDP Bazaar screens for
 * prompt-injection-style metadata).
 */
export const X402_TRACK_RECORD = {
  settled_sales: 2,
  total_usdc_settled: "0.06",
  repeat_buyer: true,
  first_settled_sale: "2026-10-16",
  settlement_txs: [
    "0x25da45482f20f0afc4c7e68963038bfac1dfa733b8a767b4cc849c1fbb17efac",
    "0xd6078de42f0490114529f0ca50cff124aacbff0ea2017b0024015a1d91c3840c",
  ],
  guarantee:
    "Failures, timeouts, and invalid input are never charged — settlement happens only after the handler returns a successful 200 response.",
} as const;

/**
 * Shared facilitator clients + resource server. One client per facilitator in the
 * pool (PRIMARY FIRST — the SDK's initialize() assigns each network's verify/settle
 * to the first live facilitator that names it); one scheme registration per ACTIVE
 * rail so the challenge builder can construct requirements for every advertised
 * network. Routes then declare `accepts: x402Accepts(price)` — one option per rail.
 */
/**
 * Snapshot-backed facilitator client (s420 CRASH FIX).
 *
 * INCIDENT (2026-12-19): the SDK re-fetches /supported itself at route init
 * (withX402 -> syncFacilitatorOnStart -> initialize()). Node's fetch from this
 * origin is INTERMITTENTLY flaky against PayAI's ELB ("TypeError: fetch failed"
 * bursts in dev.log) while the parallel curl probe succeeds — so a facilitator
 * the probe JUST confirmed alive looked dead to the SDK, its exclusive rails
 * went missing from the SDK's network map, and every route declaring them
 * threw RouteConfigurationError, which the SDK treats as fatal at startup
 * (attachBackgroundInitHandler -> process.exit(1)) — the whole beacon died
 * AFTER the multi-rail challenge had already been verified live.
 *
 * FIX: initialize() reads support through this wrapper. It retries the live
 * fetch once, then falls back to the boot probe's successful snapshot of the
 * SAME endpoint (seconds old). Because X402_RAILS is derived from exactly those
 * probe results, the SDK's network map can never disagree with the advertised
 * rails after a successful probe — a slow/flaky facilitator degrades to
 * snapshot-backed challenges instead of process death. verify()/settle() are
 * inherited untouched and always go live per payment.
 */
class ProbeBackedFacilitatorClient extends HTTPFacilitatorClient {
  constructor(
    config: { url: string },
    private readonly probeSnapshot?: SupportedSnapshot
  ) {
    super(config);
  }

  override async getSupported(): Promise<Awaited<ReturnType<HTTPFacilitatorClient["getSupported"]>>> {
    if (IS_BUILD_PHASE && this.probeSnapshot && this.probeSnapshot.kinds.length > 0) {
      // Hermetic build: answer from the static snapshot, zero network I/O.
      return this.probeSnapshot as Awaited<ReturnType<HTTPFacilitatorClient["getSupported"]>>;
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await super.getSupported();
      } catch (err) {
        lastError = err;
      }
    }
    if (this.probeSnapshot && this.probeSnapshot.kinds.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(
        `[x402-server] /supported live fetch failed twice (${this.url}) — using boot-probe snapshot (${this.probeSnapshot.kinds.length} kinds) so routes keep serving`
      );
      return this.probeSnapshot as Awaited<ReturnType<HTTPFacilitatorClient["getSupported"]>>;
    }
    throw lastError;
  }
}

export const facilitatorClients = X402_FACILITATOR_URLS.map(
  (url) => new ProbeBackedFacilitatorClient({ url }, BOOT_PROBE.snapshots.get(url))
);

export const resourceServer = X402_RAILS.reduce(
  (server, rail) => server.register(rail.network as Network, new ExactEvmScheme()),
  new x402ResourceServer(facilitatorClients)
);
