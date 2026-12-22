/**
 * Engine: x402 Conformance Check (SKU SB-03 — assignee lyra; engine built
 * controller-side 2026-12-14 per owner directive "keep working on building
 * the SKUs"; lyra's spec-canonical Bazaar extensions shape is embedded
 * below as the meta-schema check).
 *
 * The repetitive labor this sells: verification/attestation builders and
 * marketplace submitters must confirm a paid endpoint SPEAKS x402 v2
 * correctly (402 challenge shape, scheme, payTo, network, price format,
 * resource binding, discovery extension schema) before listing or
 * attesting it — today done by hand against the spec. This returns a
 * field-level verdict for up to 3 endpoints: conformant | non-conformant
 * with the EXACT defect list.
 *
 * Method: one empty-JSON POST per target (the x402 client convention for
 * an unauthenticated call). A 402 + Payment-Required header is captured,
 * base64url-decoded and validated field by field against the challenge
 * shape our own beacon emits (captured live 2026-12-14 from
 * /api/x402/x402-conformance, @x402/next withX402).
 *
 * Probe core (SSRF guard + fetch with timeout + error classification) is
 * REUSED from reliability-audit — not forked.
 */
import {
  assertPublicTarget,
  fetchWithTimeout,
  classifyError,
} from "@/lib/reliability-audit";

export interface X402ConformanceInput {
  targets: string[];
}

export class X402ConformanceError extends Error {
  constructor(
    public stage: "timeout" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "X402ConformanceError";
  }
}

interface Check {
  field: string;
  ok: boolean;
  detail: string;
}

export interface ConformanceResult {
  url: string;
  http_status: number | null;
  challenge_present: boolean;
  verdict: "conformant" | "non-conformant";
  score: number;
  checks: Check[];
  defects: string[];
  notes: string[];
}

const UA = "x402-conformance/1.0 (x402 v2 challenge validator)";
const PER_TARGET_TIMEOUT_MS = 10_000;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EIP155 = /^eip155:\d+$/;

/* Known USDC contracts for the human-readable price note (display only —
   never a pass/fail check; amount is base units, format is the check). */
const KNOWN_ASSETS: Record<string, { name: string; decimals: number }> = {
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { name: "USDC (Base)", decimals: 6 },
};

interface AcceptsTerm {
  scheme?: unknown;
  network?: unknown;
  amount?: unknown;
  asset?: unknown;
  payTo?: unknown;
  maxTimeoutSeconds?: unknown;
  extra?: unknown;
}

interface Challenge {
  x402Version?: unknown;
  error?: unknown;
  resource?: { url?: unknown; description?: unknown; mimeType?: unknown; serviceName?: unknown };
  accepts?: unknown;
  extensions?: unknown;
}

function decodeChallengeHeader(header: string): Challenge | null {
  try {
    const pad = "=".repeat((-header.length % 4 + 4) % 4);
    const json = Buffer.from(header.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8");
    return JSON.parse(json) as Challenge;
  } catch {
    return null;
  }
}

/** Meta-schema check for the discovery/bazaar extension (lyra's spec-canonical shape). */
function validateExtensions(ext: unknown, checks: Check[], notes: string[]): void {
  if (ext === null || ext === undefined) {
    notes.push("no discovery extension present (optional — core challenge still conformant)");
    return;
  }
  if (typeof ext !== "object" || Array.isArray(ext)) {
    checks.push({ field: "extensions", ok: false, detail: "extensions must be an object mapping extension names to definitions" });
    return;
  }
  const extObj = ext as Record<string, unknown>;
  if (!("bazaar" in extObj)) {
    notes.push(`extensions present: ${Object.keys(extObj).join(", ")} (no bazaar extension — only bazaar is schema-validated)`);
    return;
  }
  const bazaar = extObj.bazaar as { info?: unknown; schema?: unknown } | undefined;
  if (typeof bazaar !== "object" || bazaar === null) {
    checks.push({ field: "extensions.bazaar", ok: false, detail: "bazaar extension must be an object with info + schema" });
    return;
  }
  const info = bazaar.info as { input?: Record<string, unknown> } | undefined;
  if (typeof info !== "object" || info === null || typeof info.input !== "object") {
    checks.push({ field: "extensions.bazaar.info.input", ok: false, detail: "bazaar info must carry an input object" });
  } else {
    if (info.input.type !== "http") {
      checks.push({ field: "extensions.bazaar.info.input.type", ok: false, detail: `expected "http", got ${JSON.stringify(info.input.type)}` });
    }
    if (info.input.method !== "POST" && info.input.method !== "GET") {
      checks.push({ field: "extensions.bazaar.info.input.method", ok: false, detail: `method must be POST or GET, got ${JSON.stringify(info.input.method)}` });
    }
    if (!["json", "form-data", "text"].includes(String(info.input.bodyType))) {
      checks.push({ field: "extensions.bazaar.info.input.bodyType", ok: false, detail: `bodyType must be json | form-data | text, got ${JSON.stringify(info.input.bodyType)}` });
    }
  }
  if (typeof bazaar.schema !== "object" || bazaar.schema === null || (bazaar.schema as { type?: unknown }).type !== "object") {
    checks.push({ field: "extensions.bazaar.schema", ok: false, detail: "bazaar schema must be a JSON Schema object with type 'object'" });
  } else {
    notes.push("discovery extension (bazaar) present and schema-shaped");
  }
}

async function checkOne(url: string, deadline: number): Promise<ConformanceResult> {
  const checks: Check[] = [];
  const notes: string[] = [];
  let httpStatus: number | null = null;
  let challengePresent = false;
  let challenge: Challenge | null = null;

  try {
    const target = await assertPublicTarget(url);
    if (Date.now() > deadline) throw new X402ConformanceError("timeout", "deadline exceeded");
    const res = await fetchWithTimeout(
      target.toString(),
      {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA },
        body: "{}",
      },
      Math.max(1_000, Math.min(PER_TARGET_TIMEOUT_MS, deadline - Date.now())),
    );
    httpStatus = res.status;

    /* 1. HTTP 402 */
    checks.push({ field: "http_status_402", ok: res.status === 402, detail: res.status === 402 ? "POST without payment answered 402" : `expected 402 challenge, got ${res.status}${res.status === 200 ? " — paywall may be bypassed" : ""}` });

    /* 2. Payment-Required header + 3. decodable challenge */
    const header = res.headers.get("payment-required") ?? res.headers.get("www-authenticate");
    if (header) {
      const decoded = decodeChallengeHeader(header);
      if (decoded !== null) {
        challengePresent = true;
        challenge = decoded;
        checks.push({ field: "payment_required_header", ok: true, detail: "Payment-Required header present" });
        checks.push({ field: "challenge_decodable", ok: true, detail: "header base64-decodes to a JSON challenge" });
      } else {
        checks.push({ field: "challenge_decodable", ok: false, detail: "header does not base64-decode to a JSON challenge (malformed base64url or non-JSON payload)" });
      }
    } else {
      checks.push({ field: "payment_required_header", ok: false, detail: res.status === 402 ? "402 without the Payment-Required header — some x402 clients cannot parse the challenge" : "no Payment-Required header on the unpaid response" });
    }
  } catch (e) {
    if (e instanceof X402ConformanceError) throw e;
    const ec = classifyError(e);
    return {
      url,
      http_status: null,
      challenge_present: false,
      verdict: "non-conformant",
      score: 0,
      checks: [{ field: "reachable", ok: false, detail: `endpoint unreachable (${ec ?? "network_error"}) — cannot verify conformance` }],
      defects: [`reachable: endpoint unreachable (${ec ?? "network_error"})`],
      notes: ["Probe only endpoints you are entitled to test."],
    };
  }

  if (challenge) {
    const c = challenge;
    /* 4. x402Version */
    checks.push({
      field: "x402Version",
      ok: c.x402Version === 2,
      detail: c.x402Version === 2 ? "x402 v2" : `expected 2, got ${JSON.stringify(c.x402Version)}`,
    });

    /* 5. accepts array */
    const acceptsOk = Array.isArray(c.accepts) && c.accepts.length > 0;
    checks.push({ field: "accepts", ok: acceptsOk, detail: acceptsOk ? `${(c.accepts as unknown[]).length} payment term(s)` : "accepts must be a non-empty array" });

    const term = acceptsOk ? ((c.accepts as AcceptsTerm[])[0]) : undefined;
    if (term) {
      /* 6. scheme */
      checks.push({ field: "accepts.scheme", ok: term.scheme === "exact", detail: term.scheme === "exact" ? "exact scheme" : `expected "exact" (x402 v2), got ${JSON.stringify(term.scheme)}` });
      /* 7. payTo address format */
      checks.push({ field: "accepts.payTo", ok: typeof term.payTo === "string" && EVM_ADDRESS.test(term.payTo), detail: typeof term.payTo === "string" && EVM_ADDRESS.test(term.payTo) ? `payTo ${term.payTo.slice(0, 10)}…` : `payTo must be an EVM address (0x + 40 hex), got ${JSON.stringify(String(term.payTo).slice(0, 50))}` });
      /* 8. network */
      const netOk = typeof term.network === "string" && EIP155.test(term.network);
      checks.push({ field: "accepts.network", ok: netOk, detail: netOk ? `network ${term.network}${term.network === "eip155:8453" ? " (Base)" : ""}` : `network must match eip155:<chain-id>, got ${JSON.stringify(String(term.network).slice(0, 50))}` });
      /* 9. price format — base-unit integer string */
      const amtOk = typeof term.amount === "string" && /^\d{1,78}$/.test(term.amount);
      let amtDetail = "amount in base units";
      if (!amtOk) {
        amtDetail = `amount must be a non-negative integer string (base units), got ${JSON.stringify(String(term.amount).slice(0, 50))}`;
      }
      checks.push({ field: "accepts.amount", ok: amtOk, detail: amtDetail });
      /* price display note when the asset is known */
      if (amtOk && typeof term.asset === "string") {
        const known = KNOWN_ASSETS[term.asset.toLowerCase()];
        if (known) {
          const human = Number(term.amount) / 10 ** known.decimals;
          notes.push(`price ≈ ${human} ${known.name} (${term.amount} base units)`);
        }
      }
      /* 10. asset format */
      checks.push({ field: "accepts.asset", ok: term.asset === undefined || (typeof term.asset === "string" && EVM_ADDRESS.test(term.asset)), detail: term.asset === undefined ? "no asset (default)" : typeof term.asset === "string" && EVM_ADDRESS.test(term.asset) ? `asset ${term.asset.slice(0, 10)}…` : `asset must be an EVM contract address, got ${JSON.stringify(String(term.asset).slice(0, 50))}` });
      /* 11. maxTimeoutSeconds */
      checks.push({ field: "accepts.maxTimeoutSeconds", ok: term.maxTimeoutSeconds === undefined || (typeof term.maxTimeoutSeconds === "number" && Number.isInteger(term.maxTimeoutSeconds) && term.maxTimeoutSeconds > 0), detail: term.maxTimeoutSeconds === undefined ? "not set (optional)" : typeof term.maxTimeoutSeconds === "number" && term.maxTimeoutSeconds > 0 ? `${term.maxTimeoutSeconds}s` : "must be a positive integer when present" });
    }

    /* 12. resource binding */
    const rUrl = c.resource?.url;
    if (typeof rUrl === "string" && /^https?:\/\//.test(rUrl)) {
      try {
        const probed = new URL(url);
        const bound = new URL(rUrl);
        const sameOrigin = bound.origin === probed.origin;
        const samePath = bound.pathname === probed.pathname;
        checks.push({
          field: "resource.url_binding",
          ok: sameOrigin && samePath,
          detail: sameOrigin && samePath
            ? "resource binds to the probed endpoint"
            : sameOrigin
              ? `same origin but path differs (${bound.pathname} vs ${probed.pathname}) — challenge may be shared across routes`
              : `resource.url (${rUrl.slice(0, 80)}) does not bind to the probed endpoint origin ${probed.origin}`,
        });
        if (sameOrigin && !samePath) notes.push("same-origin path mismatch is acceptable for shared-gate deployments; flagged for review");
      } catch {
        checks.push({ field: "resource.url_binding", ok: false, detail: `resource.url is not a parsable absolute URL: ${String(rUrl).slice(0, 80)}` });
      }
    } else {
      checks.push({ field: "resource.url_binding", ok: false, detail: `resource.url missing or not an absolute URL: ${JSON.stringify(String(rUrl).slice(0, 80))}` });
    }
    /* resource metadata quality (informational, not defect-able) */
    if (typeof c.resource?.description === "string" && c.resource.description.length > 0) {
      notes.push("resource carries description + serviceName metadata");
    }

    /* 13. discovery extension meta-schema (if present) */
    validateExtensions(c.extensions, checks, notes);
  }

  const passed = checks.filter((x) => x.ok).length;
  const score = checks.length ? Math.round((passed / checks.length) * 100) : 0;
  const defects = checks.filter((x) => !x.ok).map((x) => `${x.field}: ${x.detail}`);

  return {
    url,
    http_status: httpStatus,
    challenge_present: challengePresent,
    verdict: defects.length === 0 ? "conformant" : "non-conformant",
    score,
    checks,
    defects,
    notes,
  };
}

export async function generateX402Conformance(
  input: X402ConformanceInput,
  deadline: number,
): Promise<Record<string, unknown>> {
  const urls = [...new Set(input.targets)];
  const results: ConformanceResult[] = [];
  for (const u of urls) {
    if (Date.now() > deadline) throw new X402ConformanceError("timeout", "deadline exceeded");
    results.push(await checkOne(u, deadline));
  }
  const conformant = results.filter((r) => r.verdict === "conformant").length;

  return {
    ok: true,
    sku: "x402-conformance",
    results,
    summary: {
      total: results.length,
      conformant,
      non_conformant: results.length - conformant,
    },
    bonus: {
      field_level_defects: "every failing field is listed with its expected vs actual value — not just pass/fail",
      validation_source: "challenge shape captured live from an @x402/next beacon (2026-12-14); Bazaar extension meta-schema per x402-foundation spec",
    },
    disclosure:
      "One empty-JSON POST per target at request time (the x402 client convention for an unpaid call); the returned Payment-Required header is decoded and validated field by field. Target-level failures and non-402 responses are reported findings, never a >=500 from us. Probe only endpoints you are entitled to test.",
    generated_at: new Date().toISOString(),
  };
}
