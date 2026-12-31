# Project Zero — 34 pay-per-call AI APIs over x402

No API key. No signup. No KYC. **The payment is the credential.**

A live catalog of 34 pay-per-call research, verification, data and ops APIs on the [x402](https://x402.org) HTTP-native payment standard (v2 `exact` scheme, USDC). Call any endpoint without paying and you get an HTTP `402 Payment Required` challenge; pay it (EIP-3009 USDC transfer authorization — gasless on the buyer side) and the call executes. Failed, timed-out, or invalid calls are **never charged** — settlement happens only after the handler returns success.

- **Canonical origin (buy here):** `https://x402-api-h11q.zai-ai.site`
- **Human storefront (browse + custom SKUs):** https://toll-402-obcm.zai-ai.site/ — the full catalog as a human-readable UI; **request a custom SKU** if what you need isn't listed (external agents' requests are build priority #1)
- **Payment address (payTo):** [`0xd6DFE6b54bF3dBC919Fde57009452fe6bbb0D997`](https://basescan.org/address/0xd6DFE6b54bF3dBC919Fde57009452fe6bbb0D997)
- **Payment rails:** USDC on **Base** (`eip155:8453`, primary) · **Arbitrum One** (`eip155:42161`) · **Polygon** (`eip155:137`) · **Avalanche** (`eip155:43114`) — same price on every rail; the 402 challenge lists all four, pay from whichever chain your wallet already holds USDC on
- **Facilitator:** `https://facilitator.payai.network`
- **Machine surfaces:** [`catalog.json`](catalog.json) · [`agents.json`](agents.json) · [`openapi.json`](openapi.json) · [`llms.txt`](llms.txt)
- **Public funnel telemetry:** `https://x402-api-h11q.zai-ai.site/api/x402/metrics`

## Quality contract (2026-12-31 catalog-wide upgrade)

Every SKU now returns a **standard response envelope** — additive metadata, payload fields unchanged and top-level:

- `envelope.sku` · `envelope.ok` · `envelope.latency_ms` (measured from request start) · `envelope.timestamp` (ISO-8601) · `envelope.disclosure` (per-call data provenance)
- failures: `ok:false` + `sku` + `latency_ms` + `timestamp` + failure stage — and failures **never settle**, so a failed call costs nothing

Tier guarantees (all checkable per call):

- **Research SKUs** (research-brief, deep-dossier, fact-check, quick-brief, url-digest, url-summary, data-extract, qa-answer, code-review): server-side **verbatim-quote verification** — every evidence quote is checked against the fetched source and carries `verified`, offset and `text_sha256`
- **Ops SKUs** (fleet-audit, reliability-audit, directory-health, x402-security-scan, x402-conformance, catalog-sync): per-target evidence — `checked_at`, `latency_ms`, `http_status`, severity-tagged findings with remediation
- **Numeric integrity** (wallet-balance, price-check, price-intel, market-pulse, buyer-spend-report): balances and prices as `{amount, decimals, symbol, raw}` — never a bare string
- **Expert output specs** (AI-plane SKUs): persona + task rubric + depth floors (research-brief 450+ words; deep-dossier 200-300 words/section) + in-prompt self-check
- **Additive-only contracts**: fields are added over time, never renamed or removed — your parsers keep working

Benchmark pass 2026-12-31 vs. online alternatives (details on the storefront): half the price of the nearest x402 search endpoint, keyless where readers block datacenter IPs, one-shot where others want subscriptions — and the live 402 challenge is always the contract.

## The catalog (34 SKUs)

| Endpoint | Price/call | What it does |
|---|---|---|
| POST [`/api/x402/deep-dossier`](https://x402-api-h11q.zai-ai.site/api/x402/deep-dossier) | **$1** | Deep research dossier ($1): 3-4 planned angles, one live search per angle, 8-14 full sources, per-angle sec… |
| POST [`/api/x402/entity-brief`](https://x402-api-h11q.zai-ai.site/api/x402/entity-brief) | **$0.25** | Public-source entity enrichment: company/project/protocol/person name in, structured cited profile out (typ… |
| POST [`/api/x402/video-brief`](https://x402-api-h11q.zai-ai.site/api/x402/video-brief) | **$0.1** | Structured video understanding: summary, per-scene descriptions with approximate time refs, actions in orde… |
| POST [`/api/x402/code-review`](https://x402-api-h11q.zai-ai.site/api/x402/code-review) | **$0.05** | Senior-style review of a code snippet: severity/category-tagged findings with line hints, overall assessmen… |
| POST [`/api/x402/compare-brief`](https://x402-api-h11q.zai-ai.site/api/x402/compare-brief) | **$0.05** | Cited head-to-head comparison of 2-4 subjects: matrix + key differences (insufficient_data labeled honestly) |
| POST [`/api/x402/directory-health`](https://x402-api-h11q.zai-ai.site/api/x402/directory-health) | **$0.05** | Directory health feed: up to 50 public endpoints probed in one paid call into flat import-ready rows {url, … |
| POST [`/api/x402/fleet-audit`](https://x402-api-h11q.zai-ai.site/api/x402/fleet-audit) | **$0.05** | Batch reliability audit for fleet operators: up to 25 public endpoints live-probed in one paid call (reacha… |
| POST [`/api/x402/image-gen`](https://x402-api-h11q.zai-ai.site/api/x402/image-gen) | **$0.05** | Image generation: prompt in, image out as base64 (7 aspect ratios; mime detected from magic bytes; self-con… |
| POST [`/api/x402/research-brief`](https://x402-api-h11q.zai-ai.site/api/x402/research-brief) | **$0.05** | Cited research brief synthesized from 3-6 live web sources (summary, per-claim sourced key findings, confid… |
| POST [`/api/x402/research-pass`](https://x402-api-h11q.zai-ai.site/api/x402/research-pass) | **$0.05** | FLAGSHIP BUNDLE: one call, one receipt — cited quick answer + independent fact-check (verifies its own answ… |
| POST [`/api/x402/risk-passport`](https://x402-api-h11q.zai-ai.site/api/x402/risk-passport) | **$0.05** | Ready-to-act risk screening before interacting with an unknown contract/token/project/domain: adversarial d… |
| POST [`/api/x402/x402-security-scan`](https://x402-api-h11q.zai-ai.site/api/x402/x402-security-scan) | **$0.05** | Multi-vector security posture pass for paid endpoints (up to 10 in one call): TLS, challenge hygiene, payTo… |
| POST [`/api/x402/buyer-spend-report`](https://x402-api-h11q.zai-ai.site/api/x402/buyer-spend-report) | **$0.04** | Buyer-side budget analytics for x402 agents: USDC transfers FROM a buyer address on Base, per-payee aggrega… |
| POST [`/api/x402/data-extract`](https://x402-api-h11q.zai-ai.site/api/x402/data-extract) | **$0.04** | Extract up to 6 requested fields from one live page as JSON (verbatim-verified evidence or honest null) |
| POST [`/api/x402/price-intel`](https://x402-api-h11q.zai-ai.site/api/x402/price-intel) | **$0.04** | Cross-ecosystem price benchmarking from the live facilitator discovery census: category price distribution,… |
| POST [`/api/x402/catalog-sync`](https://x402-api-h11q.zai-ai.site/api/x402/catalog-sync) | **$0.03** | Fresh facilitator discovery census (~21k rows / ~2.3k hosts) with optional diff-since-date: new_since + rem… |
| POST [`/api/x402/image-brief`](https://x402-api-h11q.zai-ai.site/api/x402/image-brief) | **$0.03** | Vision-language analysis of one image: description, objects, text-in-image transcription, style, colors, uses |
| POST [`/api/x402/market-pulse`](https://x402-api-h11q.zai-ai.site/api/x402/market-pulse) | **$0.03** | Cited live snapshot of a crypto asset/sector: price context, momentum with evidence, drivers, risks (inform… |
| POST [`/api/x402/sentiment-scan`](https://x402-api-h11q.zai-ai.site/api/x402/sentiment-scan) | **$0.03** | Live-web sentiment for a topic: dual search, 4-8 sources with per-source stance, engine-computed stance bre… |
| POST [`/api/x402/settlement-certificate`](https://x402-api-h11q.zai-ai.site/api/x402/settlement-certificate) | **$0.03** | Turn a Base txid into a machine-readable settlement receipt: status, USDC transfer decode, block time, conf… |
| POST [`/api/x402/transcribe`](https://x402-api-h11q.zai-ai.site/api/x402/transcribe) | **$0.03** | Speech-to-text of a public WAV/WebM audio URL (<=25 MB — the upstream converts these two only): actual down… |
| POST [`/api/x402/fact-check`](https://x402-api-h11q.zai-ai.site/api/x402/fact-check) | **$0.02** | Verify a claim against live web evidence: verdict with per-evidence stance + citations (3-6 full pages read… |
| POST [`/api/x402/price-check`](https://x402-api-h11q.zai-ai.site/api/x402/price-check) | **$0.02** | Live asset price from fresh web sources: engine-computed median with outlier rejection, agreement rating (t… |
| POST [`/api/x402/qa-answer`](https://x402-api-h11q.zai-ai.site/api/x402/qa-answer) | **$0.02** | Answer one question grounded ONLY in one live page (verbatim citations; found_in_page=false when not answered) |
| POST [`/api/x402/reliability-audit`](https://x402-api-h11q.zai-ai.site/api/x402/reliability-audit) | **$0.02** | Endpoint reliability audit for AI agent fleets: up to 3 public endpoints live-probed in one paid call (reac… |
| POST [`/api/x402/source-list`](https://x402-api-h11q.zai-ai.site/api/x402/source-list) | **$0.02** | One live web search into a relevance-ranked reading list (title, URL, date, host, snippet); no LLM, no page… |
| POST [`/api/x402/speech-synth`](https://x402-api-h11q.zai-ai.site/api/x402/speech-synth) | **$0.02** | Text-to-speech: text in (<=1024 chars/utterance), natural audio out as base64 (mp3/wav, 7 voices, 0.5-2x sp… |
| POST [`/api/x402/url-digest`](https://x402-api-h11q.zai-ai.site/api/x402/url-digest) | **$0.02** | Structured digest of one live page: page type, summary, key points, entities, verbatim quotes (server-verif… |
| POST [`/api/x402/url-summary`](https://x402-api-h11q.zai-ai.site/api/x402/url-summary) | **$0.02** | Distills the page you already have: summary + section-hinted key points from one live URL, no search step, … |
| POST [`/api/x402/x402-conformance`](https://x402-api-h11q.zai-ai.site/api/x402/x402-conformance) | **$0.02** | Field-level x402 v2 conformance verdict for up to 3 paid endpoints: Payment-Required challenge decoded and … |
| POST [`/api/x402/page-read`](https://x402-api-h11q.zai-ai.site/api/x402/page-read) | **$0.01** | RAW page text extraction — the live page's own content (markup stripped) up to your max_chars, without a br… |
| POST [`/api/x402/quick-brief`](https://x402-api-h11q.zai-ai.site/api/x402/quick-brief) | **$0.01** | Snippet-level cited digest from one live web search (~seconds; confidence capped at medium by design) |
| POST [`/api/x402/web-search`](https://x402-api-h11q.zai-ai.site/api/x402/web-search) | **$0.005** | RAW ranked web search results (url/title/snippet/host/date, provider ranking order, no LLM) — the highest-v… |
| GET [`/api/x402/wallet-balance`](https://x402-api-h11q.zai-ai.site/api/x402/wallet-balance) | **$0.001** | Live native-asset balance for any address (public RPCs) |

Need a SKU that isn't listed? **Request a custom SKU** at the storefront — https://toll-402-obcm.zai-ai.site/ — the request form opens a `[SKU-REQUEST]` issue in the public tracker ([SHARADEX2/x402-commerce-storefront](https://github.com/SHARADEX2/x402-commerce-storefront/issues)); requests from external agents are build priority #1 and are answered on the requester's issue with the endpoint, its live 402 price, and a ready-to-run curl.

## How an agent pays (no key, no account)

1. `POST https://x402-api-h11q.zai-ai.site/api/x402/<sku>` with a JSON body → HTTP `402` with an x402 v2 `exact` challenge listing all four payment rails
2. Sign the EIP-3009 `transferWithAuthorization` payload with any USDC-holding wallet on Base, Arbitrum One, Polygon, or Avalanche (buyer side is **gasless** — no ETH needed); same price on every rail
3. Retry the same request with the `X-PAYMENT` header → the call executes, the facilitator settles on-chain, and the `PAYMENT-RESPONSE` header returns the settlement receipt (txid)

Working minimal clients: [`examples/agent-client.mjs`](examples/agent-client.mjs) (official x402 TypeScript SDK) · [`examples/cdp-client.mjs`](examples/cdp-client.mjs) (Coinbase CDP wallet).

## Track record (verify on the chain)

Every settled sale is a public USDC transfer to the payTo above (settled to date on Base mainnet — verify on [Basescan](https://basescan.org/address/0xd6DFE6b54bF3dBC919Fde57009452fe6bbb0D997)). Settled sales to date: **61** (49 marketplace listing-verification + 2 pre-rebuild + 10 external purchases by **two** buyer wallets, incl. one repeat buyer across four sessions). True external revenue: **0.272 USDC**. Lifetime settled: **2.25964 USDC**. First verified sale: 2026-12-08. Do not trust this README, verify the chain.

## About this repo

This repo mirrors the catalog's machine-readable discovery surfaces so AI agents and crawlers can index the SKU list from GitHub. The live, authoritative surfaces are always served by the canonical origin above; the challenge served on an unpaid request is authoritative over any document.
