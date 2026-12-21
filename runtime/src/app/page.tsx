const BASE = "https://x402-api-psi.vercel.app";
const SKUS = [
  { id: "buyer-spend-report", price: "$0.04", name: "Buyer Spend Report \u2014 Buyer-side budget analytics for x402 agents: scan USDC transfers\u2026", tier: "always-on" },
  { id: "catalog-sync", price: "$0.03", name: "Discovery Catalog Sync \u2014 Fresh facilitator discovery census with optional\u2026", tier: "always-on" },
  { id: "code-review", price: "$0.05", name: "Code review with cited rationale and risk notes \u2014 paste code, get a senior-style review", tier: "ai-plane" },
  { id: "compare", price: "$0.05", name: "Compare Options API", tier: "ai-plane" },
  { id: "compare-brief", price: "$0.05", name: "Compare Brief API", tier: "ai-plane" },
  { id: "data-extract", price: "$0.04", name: "Structured data extraction from any live page \u2014 named fields with verified evidence\u2026", tier: "ai-plane" },
  { id: "deep-dossier", price: "$1.00", name: "Deep Research Dossier API \u2014 multi-angle cited deep research, $1 per call", tier: "ai-plane" },
  { id: "directory-health", price: "$0.05", name: "Directory Health Feed \u2014 Batch health probe of up to 50 x402 endpoints with import-ready\u2026", tier: "always-on" },
  { id: "entity-brief", price: "$0.25", name: "Entity Brief API", tier: "ai-plane" },
  { id: "fact-check", price: "$0.02", name: "Claim verification with per-evidence stance and citations \u2014 never guesses", tier: "ai-plane" },
  { id: "fleet-audit", price: "$0.05", name: "Fleet Audit \u2014 Batch reliability audit for agent fleets: up to 25 endpoints checked in\u2026", tier: "always-on" },
  { id: "image-brief", price: "$0.03", name: "Image Brief API", tier: "ai-plane" },
  { id: "image-gen", price: "$0.05", name: "Image Generation API", tier: "ai-plane" },
  { id: "market-pulse", price: "$0.03", name: "Live market pulse: price context, momentum and news drivers for any asset, cited", tier: "ai-plane" },
  { id: "page-read", price: "$0.01", name: "RAW page text extraction \u2014 read any URL to your character budget, $0.01 per call", tier: "ai-plane" },
  { id: "price-check", price: "$0.02", name: "Live crypto asset price with median across engines, cited \u2014 BTC ETH SOL any token", tier: "ai-plane" },
  { id: "price-intel", price: "$0.04", name: "Price Intel \u2014 Cross-ecosystem price benchmarking from the live facilitator discovery\u2026", tier: "always-on" },
  { id: "qa-answer", price: "$0.02", name: "QA Answer API", tier: "ai-plane" },
  { id: "quick-brief", price: "$0.01", name: "Cited quick answer from one live web search \u2014 in seconds, $0.01 per call", tier: "ai-plane" },
  { id: "reliability-audit", price: "$0.02", name: "Reliability audit for AI agent fleets \u2014 up to 3 endpoints checked in one paid call,\u2026", tier: "always-on" },
  { id: "research-brief", price: "$0.05", name: "Cited research brief from 3-6 live sources, per-claim citations, $0.05 per call", tier: "ai-plane" },
  { id: "research-pass", price: "$0.05", name: "Research Pass: cited answer + independent fact-check + full source list in one call", tier: "ai-plane" },
  { id: "risk-passport", price: "$0.05", name: "Risk Passport API", tier: "ai-plane" },
  { id: "sentiment-scan", price: "$0.03", name: "Sentiment Scan API", tier: "ai-plane" },
  { id: "settlement-certificate", price: "$0.03", name: "Settlement Certificate \u2014 Turn a Base txid into a machine-readable x402 settlement\u2026", tier: "always-on" },
  { id: "source-list", price: "$0.02", name: "Source List API", tier: "ai-plane" },
  { id: "speech-synth", price: "$0.02", name: "Speech Synthesis API", tier: "ai-plane" },
  { id: "transcribe", price: "$0.03", name: "Transcribe API", tier: "ai-plane" },
  { id: "url-digest", price: "$0.02", name: "URL Digest API", tier: "ai-plane" },
  { id: "url-summary", price: "$0.02", name: "URL Summary API", tier: "ai-plane" },
  { id: "video-brief", price: "$0.10", name: "Video Brief API", tier: "ai-plane" },
  { id: "wallet-balance", price: "$0.001", name: "Live wallet balance check for any address on BTC ETH BASE SOL TRON RONIN", tier: "always-on" },
  { id: "web-search", price: "$0.005", name: "RAW ranked web search results API \u2014 clean JSON, no rewriting, $0.005 per call", tier: "ai-plane" },
  { id: "x402-conformance", price: "$0.02", name: "x402 Conformance Check \u2014 Field-level x402 v2 conformance verdict for up to 3 paid\u2026", tier: "always-on" },
  { id: "x402-security-scan", price: "$0.05", name: "x402 Security Scan \u2014 Multi-vector security posture pass for paid endpoints: TLS\u2026", tier: "always-on" },
];

const c = {
  bg: "#0a0a0b", card: "#111113", line: "#1f1f23", ink: "#ededef",
  dim: "#8b8b93", acc: "#5b8cff", ok: "#43d692", warn: "#ffad47",
};
const mono = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

function Card({ children, style = {} }: { children?: React.ReactNode; style?: React.CSSProperties }) {
  return <div style={{ background: c.card, border: `1px solid ${c.line}`, borderRadius: 12, ...style }}>{children}</div>;
}

export default function Home() {
  const alwaysOn = SKUS.filter((s) => s.tier === "always-on");
  const aiPlane = SKUS.filter((s) => s.tier === "ai-plane");
  return (
    <div style={{ background: c.bg, color: c.ink, fontFamily: mono, minHeight: "100vh" }}>
      <div style={{ maxWidth: 1120, margin: "0 auto", padding: "56px 24px 80px" }}>
        <header style={{ marginBottom: 40 }}>
          <div style={{ fontSize: 13, letterSpacing: 2, color: c.dim, textTransform: "uppercase", marginBottom: 8 }}>
            x402 pay-per-call API
          </div>
          <h1 style={{ fontSize: 48, margin: "0 0 12px", fontWeight: 600, letterSpacing: -1 }}>
            toll (402) — engine host
          </h1>
          <p style={{ color: c.dim, fontSize: 15, lineHeight: 1.6, maxWidth: 720, margin: 0 }}>
            Always-on x402 endpoints. No API key, no signup, no KYC — your agent pays
            USDC per call over HTTP 402 on Base, Arbitrum One, Polygon or Avalanche
            (buyer side gasless via transferWithAuthorization). Payouts settle
            directly to the operator wallet. This host runs on serverless
            infrastructure and serves payment challenges around the clock.
          </p>
        </header>

        <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12, marginBottom: 40 }}>
          <Card style={{ padding: 20 }}>
            <div style={{ color: c.dim, fontSize: 12, marginBottom: 6 }}>ENDPOINTS</div>
            <div style={{ fontSize: 26, fontWeight: 600 }}>{SKUS.length}</div>
            <div style={{ color: c.dim, fontSize: 13 }}>POST /api/x402/&lt;sku&gt;</div>
          </Card>
          <Card style={{ padding: 20 }}>
            <div style={{ color: c.dim, fontSize: 12, marginBottom: 6 }}>ALWAYS-ON ENGINES</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: c.ok }}>{alwaysOn.length}</div>
            <div style={{ color: c.dim, fontSize: 13 }}>challenge + engine + settle 24/7</div>
          </Card>
          <Card style={{ padding: 20 }}>
            <div style={{ color: c.dim, fontSize: 12, marginBottom: 6 }}>CHALLENGE-PLANE SKUS</div>
            <div style={{ fontSize: 26, fontWeight: 600, color: c.warn }}>{aiPlane.length}</div>
            <div style={{ color: c.dim, fontSize: 13 }}>24/7 payment challenge; engine at the primary origin until activation</div>
          </Card>
          <Card style={{ padding: 20 }}>
            <div style={{ color: c.dim, fontSize: 12, marginBottom: 6 }}>PAYMENT RAILS</div>
            <div style={{ fontSize: 26, fontWeight: 600 }}>4</div>
            <div style={{ color: c.dim, fontSize: 13 }}>USDC on Base / Arbitrum / Polygon / Avalanche</div>
          </Card>
        </section>

        <h2 style={{ fontSize: 14, letterSpacing: 1.5, color: c.dim, textTransform: "uppercase", margin: "0 0 12px" }}>
          How to call
        </h2>
        <Card style={{ padding: 20, marginBottom: 24, fontSize: 13, lineHeight: 1.7 }}>
          <div>1. <b>Unpaid probe</b> — POST any endpoint, receive HTTP 402 with the live payment challenge (price, payTo, rails).</div>
          <div>2. <b>Pay</b> — an x402 client (x402-fetch / @x402/fetch / x402 Python) signs the USDC transferWithAuthorization for the challenge.</div>
          <div>3. <b>Retry</b> — the same POST with the X-PAYMENT header; the engine runs, settles, and returns 200.</div>
          <div style={{ color: c.dim, marginTop: 8 }}>
            Settlement happens only after the engine returns a successful result — a failed call is never charged.
          </div>
        </Card>
        <Card style={{ padding: "12px 20px", marginBottom: 40, fontSize: 12, color: c.dim, lineHeight: 1.6 }}>
          <b style={{ color: c.ok }}>always-on</b> = challenge + engine + settlement run on this host around the clock ·{" "}
          <b style={{ color: c.warn }}>challenge plane</b> = the 24/7 payment challenge is served here; that SKU&apos;s engine
          runs at the operator&apos;s primary origin until its always-on activation — a paid call that cannot be fulfilled
          here is never charged.
        </Card>

        <h2 style={{ fontSize: 14, letterSpacing: 1.5, color: c.dim, textTransform: "uppercase", margin: "0 0 12px" }}>
          Catalog — {SKUS.length} SKUs
        </h2>
        <Card style={{ padding: 0, overflow: "hidden", marginBottom: 40 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", color: c.dim }}>
                {["endpoint", "service", "price", "status"].map((h) => (
                  <th key={h} style={{ padding: "12px 16px", borderBottom: `1px solid ${c.line}`, fontWeight: 500 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {SKUS.map((s) => (
                <tr key={s.id}>
                  <td style={{ padding: "10px 16px", borderBottom: `1px solid ${c.line}` }}>/api/x402/{s.id}</td>
                  <td style={{ padding: "10px 16px", borderBottom: `1px solid ${c.line}`, color: c.dim }}>{s.name}</td>
                  <td style={{ padding: "10px 16px", borderBottom: `1px solid ${c.line}` }}><b>{s.price}</b></td>
                  <td style={{ padding: "10px 16px", borderBottom: `1px solid ${c.line}`, color: s.tier === "always-on" ? c.ok : c.warn, fontSize: 12 }}>
                    {s.tier === "always-on" ? "always-on" : "challenge plane"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>

        <h2 style={{ fontSize: 14, letterSpacing: 1.5, color: c.dim, textTransform: "uppercase", margin: "0 0 12px" }}>
          Machine surfaces
        </h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12, marginBottom: 40 }}>
          {[
            ["/llms.txt", "catalog (llmstxt.org)"],
            ["/openapi.json", "OpenAPI 3.1 spec"],
            ["/agents.json", "agent capability doc"],
            ["/.well-known/x402", "well-known discovery"],
            ["/api/x402/metrics", "funnel metrics (public)"],
          ].map(([p, d]) => (
            <Card key={p} style={{ padding: "14px 16px", fontSize: 13 }}>
              <a href={p} style={{ color: c.acc, textDecoration: "none" }}>{p}</a>
              <div style={{ color: c.dim, marginTop: 4 }}>{d}</div>
            </Card>
          ))}
        </div>

        <footer style={{ borderTop: `1px solid ${c.line}`, paddingTop: 24, color: c.dim, fontSize: 13, lineHeight: 1.8 }}>
          <div>
            Human-friendly storefront:{" "}
            <a href="https://x402-commerce-storefront.vercel.app/" style={{ color: c.acc }}>
              x402-commerce-storefront.vercel.app
            </a>
          </div>
          <div>
            Need a custom SKU? Open an issue on the storefront repo — custom requests are prioritized.
          </div>
          <div style={{ marginTop: 12 }}>
            x402 v2 (transferWithAuthorization) — facilitator-verified settlements. Self-hostable: this exact runtime is open in the repo.
          </div>
        </footer>
      </div>
    </div>
  );
}
