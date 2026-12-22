/**
 * Authoritative SKU table for this host (generated s424 from the beacon's
 * live route configs — same prices, same endpoints). One source feeds the
 * stub routes, the landing page and the public discovery surfaces.
 */
export interface SkuMeta {
  price: string;
  method: "GET" | "POST";
  service: string;
  desc: string;
  tier: "always-on" | "ai-plane";
}

export const SKU_TABLE: Record<string, SkuMeta> = {
  "buyer-spend-report": { price: "$0.04", method: "POST", service: "Buyer Spend Report \u2014 Buyer-side budget analytics for x402 agents: scan USDC transfers FROM a buyer address on Base, per-payee aggregation, run-rate, concentration flags and a budget verdict \u2014 the spend audit agent operators do by hand, $0.04/call", desc: "Buyer Spend Report \u2014 Buyer-side budget analytics for x402 agents: scan USDC transfers FROM a buyer address on Base, per-payee aggregation,", tier: "always-on" },
  "catalog-sync": { price: "$0.03", method: "POST", service: "Discovery Catalog Sync \u2014 Fresh facilitator discovery census with optional diff-since-date (new/removed endpoints) in one paid call, $0.03/call", desc: "Discovery Catalog Sync \u2014 Fresh facilitator discovery census with optional diff-since-date (new/removed endpoints) in one paid call,", tier: "always-on" },
  "code-review": { price: "$0.05", method: "POST", service: "Code review with cited rationale and risk notes \u2014 paste code, get a senior-style review", desc: "Code review with cited rationale and risk notes \u2014 paste code, get a senior-style review", tier: "ai-plane" },
  "compare": { price: "$0.05", method: "POST", service: "Compare Options API", desc: "Compare Options API", tier: "ai-plane" },
  "compare-brief": { price: "$0.05", method: "POST", service: "Compare Brief API", desc: "Compare Brief API", tier: "ai-plane" },
  "data-extract": { price: "$0.04", method: "POST", service: "Structured data extraction from any live page \u2014 named fields with verified evidence quotes", desc: "Structured data extraction from any live page \u2014 named fields with verified evidence quotes", tier: "ai-plane" },
  "deep-dossier": { price: "$1.00", method: "POST", service: "Deep Research Dossier API \u2014 multi-angle cited deep research, $1 per call", desc: "Deep Research Dossier API \u2014 multi-angle cited deep research, $1 per call", tier: "ai-plane" },
  "directory-health": { price: "$0.05", method: "POST", service: "Directory Health Feed \u2014 Batch health probe of up to 50 x402 endpoints with import-ready directory rows (status, latency, x402_alive), $0.05/call", desc: "Directory Health Feed \u2014 Batch health probe of up to 50 x402 endpoints with import-ready directory rows (status, latency, x402_alive),", tier: "always-on" },
  "entity-brief": { price: "$0.25", method: "POST", service: "Entity Brief API", desc: "Entity Brief API", tier: "ai-plane" },
  "fact-check": { price: "$0.02", method: "POST", service: "Claim verification with per-evidence stance and citations \u2014 never guesses", desc: "Claim verification with per-evidence stance and citations \u2014 never guesses", tier: "ai-plane" },
  "fleet-audit": { price: "$0.05", method: "POST", service: "Fleet Audit \u2014 Batch reliability audit for agent fleets: up to 25 endpoints checked in one paid call (reachability, latency, redirects, TLS, optional x402 probe, fleet score + repair checklist), $0.05/call", desc: "Fleet Audit \u2014 Batch reliability audit for agent fleets: up to 25 endpoints checked in one paid call (reachability, latency, redirects, TLS,", tier: "always-on" },
  "image-brief": { price: "$0.03", method: "POST", service: "Image Brief API", desc: "Image Brief API", tier: "ai-plane" },
  "image-gen": { price: "$0.05", method: "POST", service: "Image Generation API", desc: "Image Generation API", tier: "ai-plane" },
  "market-pulse": { price: "$0.03", method: "POST", service: "Live market pulse: price context, momentum and news drivers for any asset, cited", desc: "Live market pulse: price context, momentum and news drivers for any asset, cited", tier: "ai-plane" },
  "page-read": { price: "$0.01", method: "POST", service: "RAW page text extraction \u2014 read any URL to your character budget, $0.01 per call", desc: "RAW page text extraction \u2014 read any URL to your character budget, $0.01 per call", tier: "always-on" },
  "price-check": { price: "$0.02", method: "POST", service: "Live crypto asset price with median across engines, cited \u2014 BTC ETH SOL any token", desc: "Live crypto asset price with median across engines, cited \u2014 BTC ETH SOL any token", tier: "ai-plane" },
  "price-intel": { price: "$0.04", method: "POST", service: "Price Intel \u2014 Cross-ecosystem price benchmarking from the live facilitator discovery census: category price distribution (min/p25/median/p75/p90/max), your price's percentile position + competitive verdict, example listings \u2014 set listing prices with evidence, $0.04/call", desc: "Price Intel \u2014 Cross-ecosystem price benchmarking from the live facilitator discovery census: category price distribution", tier: "always-on" },
  "qa-answer": { price: "$0.02", method: "POST", service: "QA Answer API", desc: "QA Answer API", tier: "ai-plane" },
  "quick-brief": { price: "$0.01", method: "POST", service: "Cited quick answer from one live web search \u2014 in seconds, $0.01 per call", desc: "Cited quick answer from one live web search \u2014 in seconds, $0.01 per call", tier: "ai-plane" },
  "reliability-audit": { price: "$0.02", method: "POST", service: "Reliability audit for AI agent fleets \u2014 up to 3 endpoints checked in one paid call, $0.02 (3-for-1 bonus)", desc: "Reliability audit for AI agent fleets \u2014 up to 3 endpoints checked in one paid call, $0.02 (3-for-1 bonus)", tier: "always-on" },
  "research-brief": { price: "$0.05", method: "POST", service: "Cited research brief from 3-6 live sources, per-claim citations, $0.05 per call", desc: "Cited research brief from 3-6 live sources, per-claim citations, $0.05 per call", tier: "ai-plane" },
  "research-pass": { price: "$0.05", method: "POST", service: "Research Pass: cited answer + independent fact-check + full source list in one call", desc: "Research Pass: cited answer + independent fact-check + full source list in one call", tier: "ai-plane" },
  "risk-passport": { price: "$0.05", method: "POST", service: "Risk Passport API", desc: "Risk Passport API", tier: "ai-plane" },
  "sentiment-scan": { price: "$0.03", method: "POST", service: "Sentiment Scan API", desc: "Sentiment Scan API", tier: "ai-plane" },
  "settlement-certificate": { price: "$0.03", method: "POST", service: "Settlement Certificate \u2014 Turn a Base txid into a machine-readable x402 settlement receipt: status, USDC transfer decode (from/to/amount), block time, confirmations, Basescan link, match verdicts against an expected payTo/amount \u2014 dispute and refund evidence in one paid call, $0.03/call", desc: "Settlement Certificate \u2014 Turn a Base txid into a machine-readable x402 settlement receipt: status, USDC transfer decode (from/to/amount),", tier: "always-on" },
  "source-list": { price: "$0.02", method: "POST", service: "Source List API", desc: "Source List API", tier: "ai-plane" },
  "speech-synth": { price: "$0.02", method: "POST", service: "Speech Synthesis API", desc: "Speech Synthesis API", tier: "ai-plane" },
  "transcribe": { price: "$0.03", method: "POST", service: "Transcribe API", desc: "Transcribe API", tier: "ai-plane" },
  "url-digest": { price: "$0.02", method: "POST", service: "URL Digest API", desc: "URL Digest API", tier: "ai-plane" },
  "url-summary": { price: "$0.02", method: "POST", service: "URL Summary API", desc: "URL Summary API", tier: "ai-plane" },
  "video-brief": { price: "$0.10", method: "POST", service: "Video Brief API", desc: "Video Brief API", tier: "ai-plane" },
  "wallet-balance": { price: "$0.001", method: "GET", service: "Live wallet balance check for any address on BTC ETH BASE SOL TRON RONIN", desc: "Live wallet balance check for any address on BTC ETH BASE SOL TRON RONIN", tier: "always-on" },
  "web-search": { price: "$0.005", method: "POST", service: "RAW ranked web search results API \u2014 clean JSON, no rewriting, $0.005 per call", desc: "RAW ranked web search results API \u2014 clean JSON, no rewriting, $0.005 per call", tier: "ai-plane" },
  "x402-conformance": { price: "$0.02", method: "POST", service: "x402 Conformance Check \u2014 Field-level x402 v2 conformance verdict for up to 3 paid endpoints (challenge shape, scheme, payTo, network, price, resource binding), $0.02/call", desc: "x402 Conformance Check \u2014 Field-level x402 v2 conformance verdict for up to 3 paid endpoints (challenge shape, scheme, payTo, network,", tier: "always-on" },
  "x402-security-scan": { price: "$0.05", method: "POST", service: "x402 Security Scan \u2014 Multi-vector security posture pass for paid endpoints: TLS enforcement, x402 challenge hygiene (payTo validity, network format, version), advertised-vs-charged price drift, security headers, discovery surfaces \u2014 severity-ranked findings, posture score, remediation checklist, $0.05/call", desc: "x402 Security Scan \u2014 Multi-vector security posture pass for paid endpoints: TLS enforcement, x402 challenge hygiene (payTo validity,", tier: "always-on" },
};
