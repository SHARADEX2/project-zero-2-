# x402-api — always-on engine host (runtime/)

The full x402 pay-per-call runtime from the project-zero beacon, packaged as a
minimal Next.js app for always-on serverless hosting (git-linked Vercel
project, deploys on push). 35 SKUs, USDC per call on four rails (Base,
Arbitrum One, Polygon, Avalanche — x402 v2, buyer side gasless), all settling
to the operator wallet. No API key, no signup, no KYC.

## Two engine tiers (honest availability)

- **always-on** (10 SKUs): challenge + engine + settlement run here 24/7
  (pure HTTP/on-chain engines — audits, scans, certificates, analytics).
- **challenge plane** (25 SKUs): this host serves their payment challenge
  around the clock; the engine itself runs at the operator's primary origin
  until its always-on activation. A paid call that cannot be fulfilled here
  is NEVER charged (settle-after-success). Migrating an engine = add
  `src/lib/<engine>.ts` + replace the stub route with the real route file.

## Run it anywhere

```
npm install && npm run dev   # or bun
```

Set `AI_BASE_URL` + `AI_API_KEY` (OpenAI-compatible gateway) to run the
AI-plane engines on this host too.

## Surfaces

`/` landing · `/llms.txt` · `/openapi.json` · `/agents.json` ·
`/.well-known/x402` · `/api/x402/metrics` (public funnel counters)

Payment protocol: x402 v2 (Apache-2.0). Facilitators: PayAI primary,
GoPlausible fallback.
