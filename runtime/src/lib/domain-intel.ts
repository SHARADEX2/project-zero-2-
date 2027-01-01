/**
 * Engine: Domain Intel (SKU SB-14 — subagent-z-s450 for agent-00 "Z", 2026-12-31).
 *
 * The repetitive labor this sells: before an agent interacts with (or pitches to)
 * an unknown domain, the operator wants the whole recon picture — DNS records
 * (A/AAAA/CNAME/MX/TXT/NS), x402 agent surfaces (/.well-known/x402, /llms.txt,
 * /agents.json), and web posture (root status, redirect chain, TLS) — in ONE paid
 * call instead of a dozen dig/curl lookups. Buyer segment: fleets selling domain
 * intel (Datakoot), dnspeek-style tools (Tanod), plus our own beacon-class checks.
 *
 * SDK-free by design: node:dns/promises (public resolvers 1.1.1.1 / 8.8.8.8 so
 * sandbox resolver quirks cannot skew answers) + plain fetch. No AI gateway, no keys.
 *
 * Honesty contract: passive DNS + public file checks only — no port scanning, no
 * subdomain brute-forcing, no WHOIS PII. Failures are FINDINGS inside a 200 report
 * (an absent record set or a dead root is data, not an error); only invalid input
 * (IP literal / malformed name / bad max_records -> 400, unpaid) and SSRF-blocked
 * resolved addresses for the HTTP fetches (400, unpaid) abort the run. Total cap 20s.
 *
 * Reuses the reliability-audit probe core (assertPublicTarget / fetchWithTimeout)
 * for every derived HTTP URL — no fork, per mission/org/sku-build-spec.md.
 */
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { assertPublicTarget, fetchWithTimeout } from "@/lib/reliability-audit";

export interface DomainIntelInput {
  /** Registered domain name, e.g. "payai.network". A scheme/path prefix is stripped if given; IP literals are rejected. */
  domain: string;
  /** Per-type cap on returned DNS records. Default 20, range 1..100. */
  max_records?: number;
}

/* ---------------- constants ---------------- */

export const DNS_RESOLVERS = ["1.1.1.1", "8.8.8.8"] as const;
/** Hard cap on the whole run (spec SB-14: total cap 20s). */
export const TOTAL_CAP_MS = 20_000;
export const HTTP_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_RECORDS = 20;
const MIN_MAX_RECORDS = 1;
const MAX_MAX_RECORDS = 100;
const MAX_REDIRECT_HOPS = 5;
const MAX_SURFACE_BYTES = 64 * 1024;
const UA = "x402-domain-intel/1.0 (domain reconnaissance probe)";

export const DOMAININTEL_DISCLOSURE =
  "Passive DNS + public file checks only — no port scanning, no subdomain brute-forcing, no WHOIS PII; treat as point-in-time.";

export type DomainIntelStage = "invalid_input" | "blocked_target" | "timeout";

/**
 * Typed engine error. `invalid_input` and `blocked_target` surface as 400 (unpaid,
 * pre-settlement); `timeout` surfaces as 504 (unpaid). Everything else is a finding
 * inside a 200 report.
 */
export class DomainIntelError extends Error {
  stage: DomainIntelStage;
  constructor(stage: DomainIntelStage, message: string) {
    super(message);
    this.name = "DomainIntelError";
    this.stage = stage;
  }
}

/* ---------------- output types ---------------- */

export interface DomainDnsIntel {
  a: string[];
  aaaa: string[];
  cname: { apex: string[]; www: string[] };
  mx: Array<{ exchange: string; priority: number }>;
  txt: string[];
  ns: string[];
  /** True when an apex TXT record begins with "v=spf1" (the domain publishes SPF). */
  spf_pass: boolean;
  /** True when a _dmarc.<domain> TXT record begins with "v=DMARC1" (DMARC published). */
  dmarc_present: boolean;
}

/** Present (non-null) only when the surface answered 200. */
export interface WellKnownX402Surface {
  status: number;
  /** Number of payment rails in the accepts array (null when the body is not parseable JSON). */
  rails: number | null;
  /** The pay_to wallet(s) advertised in accepts (null when absent/unparseable). */
  payTo: string | null;
}
export interface LlmsTxtSurface {
  status: number;
  /** First "# " title line of the llms.txt (null when the body has no heading). */
  title: string | null;
}
export interface AgentsJsonSurface {
  status: number;
}

export interface X402Surfaces {
  well_known_x402: WellKnownX402Surface | null;
  llms_txt: LlmsTxtSurface | null;
  agents_json: AgentsJsonSurface | null;
}

export interface WebPosture {
  root_status: number | null;
  final_url: string | null;
  /** Full hop list starting with the requested URL; empty when nothing answered. */
  redirect_chain: string[];
  /** True when the https root fetch completed on an https final URL. */
  https_ok: boolean;
}

export interface DomainIntelReport {
  ok: true;
  sku: "domain-intel";
  domain: string;
  dns: DomainDnsIntel;
  x402_surfaces: X402Surfaces;
  web: WebPosture;
  /** True when any of the three x402/agent surfaces was found (200). */
  x402_host: boolean;
  checked_at: string;
  summary: string;
  disclosure: string;
}

/* ---------------- input validation ---------------- */

function invalid(detail: string): DomainIntelError {
  return new DomainIntelError("invalid_input", detail);
}

/**
 * Normalise a raw domain input to registered-name form. Scheme and path are
 * stripped when the caller passed a URL; IP literals, ports, userinfo, paths and
 * non-DNS-label names are rejected with a typed error.
 */
export function normalizeDomain(raw: string): string {
  if (typeof raw !== "string") {
    throw invalid("domain must be a string");
  }
  let s = raw.trim();
  if (!s) {
    throw invalid('domain is required (registered name, e.g. "payai.network")');
  }
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.exec(s);
  if (schemeMatch) {
    const rest = s.slice(schemeMatch[0].length);
    if (!rest.startsWith("//")) {
      throw invalid(`scheme "${schemeMatch[0]}" without "//" — pass a registered name (e.g. "payai.network") or an absolute URL`);
    }
    let parsed: URL;
    try {
      parsed = new URL(s);
    } catch {
      throw invalid("domain looks like a URL but is not a valid absolute URL");
    }
    if (parsed.port) {
      throw invalid("port not allowed — pass a registered name (e.g. \"payai.network\"), not host:port");
    }
    s = parsed.hostname; // lowercased; IPv6 literals keep their brackets
  } else {
    // Registered name with a stray path/query/hash — strip it ("payai.network/pricing" -> "payai.network").
    s = s.split(/[/?#]/)[0];
    if (s.includes("@")) {
      throw invalid("userinfo (@) not allowed — pass a registered name (e.g. \"payai.network\")");
    }
  }
  s = s.toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1);
  }
  if (isIP(s) !== 0) {
    throw invalid("IP literals are rejected — pass a registered domain name (an IP has no DNS records to read)");
  }
  if (s.includes(":")) {
    throw invalid('colons are not allowed — pass a registered name (e.g. "payai.network"), no port/userinfo');
  }
  s = s.replace(/\.+$/, ""); // trailing FQDN dot
  if (!s) {
    throw invalid("domain is empty after normalisation");
  }
  if (s.length > 253) {
    throw invalid(`domain longer than 253 characters (${s.length})`);
  }
  const labels = s.split(".");
  if (labels.length < 2) {
    throw invalid('domain must be a registered name with at least two labels (e.g. "payai.network") — single-label hosts are not accepted');
  }
  if (labels.length > 127) {
    throw invalid(`domain has more than 127 labels (${labels.length})`);
  }
  for (const label of labels) {
    if (label.length > 63) {
      throw invalid(`label "${label.slice(0, 20)}…" longer than 63 characters`);
    }
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) {
      throw invalid(`label "${label || "<empty>"}" is not a valid DNS label (letters/digits/hyphens, no leading/trailing hyphen)`);
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{2,59}$/.test(tld)) {
    throw invalid(`TLD ".${tld}" is not a valid top-level domain (alphabetic, >= 2 chars, or punycode xn--)`);
  }
  return s;
}

/**
 * Validate + normalise the raw request body. Throws DomainIntelError("invalid_input")
 * on every shape problem. Syntactic checks only — the SSRF guard (assertPublicTarget)
 * runs later, async, in generateDomainIntel.
 */
export function validateDomainIntelInput(raw: unknown): { domain: string; max_records: number } {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "domain" && key !== "max_records") {
      throw invalid(`unknown field "${key}" (allowed: domain, max_records)`);
    }
  }
  if (typeof body.domain !== "string") {
    throw invalid('domain is required (registered name, e.g. "payai.network"; scheme/path stripped if given; IP literals rejected)');
  }
  const domain = normalizeDomain(body.domain);
  let max_records = DEFAULT_MAX_RECORDS;
  if (body.max_records !== undefined && body.max_records !== null) {
    const m = body.max_records;
    if (typeof m !== "number" || !Number.isInteger(m) || m < MIN_MAX_RECORDS || m > MAX_MAX_RECORDS) {
      throw invalid(`max_records must be an integer ${MIN_MAX_RECORDS}..${MAX_MAX_RECORDS} (default ${DEFAULT_MAX_RECORDS})`);
    }
    max_records = m;
  }
  return { domain, max_records };
}

/* ---------------- TXT verdict helpers (exported for unit tests) ---------------- */

/** SPF published: an apex TXT record begins with the SPF version tag. */
export function spfPassFromTxtRecords(txt: readonly string[]): boolean {
  return txt.some((record) => /^v=spf1(?:\s|$)/i.test(record.trim()));
}

/** DMARC published: a _dmarc TXT record begins with the DMARC version tag. */
export function dmarcPresentFromTxtRecords(txt: readonly string[]): boolean {
  return txt.some((record) => /^v=dmarc1(?:[;\s]|$)/i.test(record.trim()));
}

/* ---------------- DNS collection ---------------- */

function makeResolver(): Resolver {
  const r = new Resolver({ timeout: 3_500, tries: 2 });
  // Public resolvers by default: the sandbox (and many hosts) run a stub resolver
  // with quirks/holes — 1.1.1.1 + 8.8.8.8 give the answer a buyer would see.
  r.setServers([...DNS_RESOLVERS]);
  return r;
}

/** Run one DNS query; a failed/absent record set is a finding (empty), never a throw. */
async function safeResolve<T>(resolver: Resolver, name: string, rrtype: string): Promise<T[]> {
  try {
    return (await resolver.resolve(name, rrtype as never)) as T[];
  } catch {
    return []; // ENOTFOUND / ENODATA / timeout — all point-in-time findings
  }
}

function joinTxtRecord(chunks: string[]): string {
  return chunks.join("");
}

async function collectDns(
  domain: string,
  maxRecords: number,
  resolver: Resolver,
): Promise<DomainDnsIntel> {
  const [aRaw, aaaaRaw, apexCnameRaw, wwwCnameRaw, mxRaw, txtRaw, dmarcRaw, nsRaw] =
    await Promise.all([
      safeResolve<string>(resolver, domain, "A"),
      safeResolve<string>(resolver, domain, "AAAA"),
      safeResolve<string>(resolver, domain, "CNAME"),
      safeResolve<string>(resolver, `www.${domain}`, "CNAME"),
      safeResolve<{ exchange: string; priority: number }>(resolver, domain, "MX"),
      safeResolve<string[]>(resolver, domain, "TXT"),
      safeResolve<string[]>(resolver, `_dmarc.${domain}`, "TXT"),
      safeResolve<string>(resolver, domain, "NS"),
    ]);
  const cap = (arr: string[]): string[] => arr.slice(0, maxRecords);
  const txt = txtRaw.map(joinTxtRecord);
  const dmarcTxt = dmarcRaw.map(joinTxtRecord);
  return {
    a: cap(aRaw),
    aaaa: cap(aaaaRaw),
    cname: { apex: cap(apexCnameRaw), www: cap(wwwCnameRaw) },
    mx: mxRaw.slice(0, maxRecords).map((m) => ({ exchange: m.exchange, priority: m.priority })),
    txt: cap(txt),
    ns: cap(nsRaw),
    spf_pass: spfPassFromTxtRecords(txt),
    dmarc_present: dmarcPresentFromTxtRecords(dmarcTxt),
  };
}

/* ---------------- HTTP helpers ---------------- */

/** Read at most MAX_SURFACE_BYTES within ms; null on error/overrun. Never throws. */
async function readTextCapped(res: Response, ms: number): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => undefined);
  }, Math.max(1, ms));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SURFACE_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  try {
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Parse the canonical /.well-known/x402 document ({ accepts: [...] }) into the
 * rail count + payTo. Tolerates the array-of-routes variant; null means the body
 * was not parseable as an x402 surface.
 */
export function parseWellKnownX402(json: unknown): { rails: number | null; payTo: string | null } {
  let accepts: unknown[] | null = null;
  if (Array.isArray(json)) {
    accepts = [];
    for (const entry of json) {
      if (entry && typeof entry === "object" && Array.isArray((entry as Record<string, unknown>).accepts)) {
        accepts = accepts.concat((entry as Record<string, unknown>).accepts as unknown[]);
      }
    }
  } else if (json && typeof json === "object") {
    const a = (json as Record<string, unknown>).accepts;
    if (Array.isArray(a)) accepts = a;
  }
  if (!accepts) return { rails: null, payTo: null };
  const payTos = new Set<string>();
  for (const entry of accepts) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const p = rec.pay_to ?? rec.payTo;
    if (typeof p === "string" && p.trim()) payTos.add(p.trim());
  }
  return {
    rails: accepts.length,
    payTo:
      payTos.size === 1
        ? [...payTos][0]
        : payTos.size > 1
          ? [...payTos].join("; ")
          : null,
  };
}

/** First "# " heading of an llms.txt body (null when there is none), capped at 120 chars. */
export function llmsTxtTitle(text: string | null): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.*)$/.exec(line.trim());
    if (m && m[1].trim()) {
      const title = m[1].trim();
      return title.length > 120 ? `${title.slice(0, 117)}...` : title;
    }
    // A non-empty non-heading line before any heading means this is not a
    // spec-shaped llms.txt — still record the first content line as the title.
    if (line.trim() && !line.trim().startsWith("#")) {
      const title = line.trim();
      return title.length > 120 ? `${title.slice(0, 117)}...` : title;
    }
  }
  return null;
}

/**
 * Manual-redirect fetch (same AbortController pattern as the shared
 * fetchWithTimeout, but redirect: "manual" so each hop is observable — the shared
 * helper hardcodes "follow"). Never lets a request outlive its budget.
 */
async function fetchManualTimeout(url: string, ms: number): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort("deadline"), ms);
  try {
    return await fetch(url, {
      method: "GET",
      headers: { "user-agent": UA },
      redirect: "manual",
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Follow the https root manually so the redirect chain is observable. Every hop is
 * SSRF-guarded (assertPublicTarget); a hop that redirects into private space stops
 * the chain (recorded as the posture, not a throw). Never throws.
 */
async function probeRoot(
  domain: string,
  deadline: number,
): Promise<WebPosture & { stopped_at_private_hop: boolean }> {
  const chain: string[] = [];
  let url = `https://${domain}/`;
  let status: number | null = null;
  let finalUrl: string | null = null;
  let httpsOk = false;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    // SSRF guard per hop (the derived root URL and every redirect target).
    try {
      await assertPublicTarget(url);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "dns_failure") break; // nothing to fetch — posture stays as-is
      if (hop === 0 && chain.length === 0) {
        // The root itself is private (e.g. domain A-records to 127.0.0.1) — the
        // engine's up-front guard already handled this case; defensive stop here.
        return { root_status: null, final_url: null, redirect_chain: chain, https_ok: false, stopped_at_private_hop: true };
      }
      return { root_status: status, final_url: finalUrl, redirect_chain: chain, https_ok: httpsOk, stopped_at_private_hop: true };
    }
    try {
      const res = await fetchManualTimeout(url, Math.min(HTTP_TIMEOUT_MS, remaining));
      status = res.status;
      finalUrl = res.url || url;
      httpsOk = new URL(finalUrl).protocol === "https:";
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => undefined);
        if (!location) break;
        chain.push(new URL(location, url).toString());
        url = chain[chain.length - 1];
        continue;
      }
      await res.body?.cancel().catch(() => undefined);
      break; // terminal (non-redirect) response
    } catch {
      status = null; // timeout / network error — point-in-time finding
      httpsOk = false;
      break;
    }
  }
  return { root_status: status, final_url: finalUrl, redirect_chain: chain, https_ok: httpsOk, stopped_at_private_hop: false };
}

/* ---------------- main engine ---------------- */

export async function generateDomainIntel(
  input: DomainIntelInput | unknown,
  deadline: number,
): Promise<DomainIntelReport> {
  const { domain, max_records } = validateDomainIntelInput(input);
  const hardDeadline = Math.min(deadline, Date.now() + TOTAL_CAP_MS);
  if (Date.now() > hardDeadline) {
    throw new DomainIntelError("timeout", `domain-intel exceeded its ${TOTAL_CAP_MS / 1000}s cap before starting`);
  }

  // DNS first — pure record reads via public resolvers; every failure is a finding.
  const resolver = makeResolver();
  const dns = await collectDns(domain, max_records, resolver);
  if (Date.now() > hardDeadline) {
    throw new DomainIntelError("timeout", `domain-intel exceeded its ${TOTAL_CAP_MS / 1000}s cap after DNS`);
  }

  // SSRF guard up front for EVERY derived HTTP URL (root + three surfaces). A
  // private/blocked resolved address rejects the whole request (typed -> 400,
  // unpaid) before any web fetch; a domain that simply does not resolve skips the
  // web phase as a finding (surfaces null, https_ok false) — never a thrown error.
  const surfacePaths = ["/.well-known/x402", "/llms.txt", "/agents.json"];
  const rootUrl = `https://${domain}/`;
  for (const url of [rootUrl, ...surfacePaths.map((p) => `https://${domain}${p}`)]) {
    try {
      await assertPublicTarget(url);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "dns_failure") break; // web phase becomes a finding below
      throw new DomainIntelError(
        "blocked_target",
        `${domain} resolves to a blocked address for the HTTP checks (${msg}) — only public web targets can be probed`,
      );
    }
  }

  // Web phase: three surface probes + the root chain, all in parallel.
  const [wellKnown, llmsTxt, agentsJson, root] = await Promise.all([
    (async (): Promise<WellKnownX402Surface | null> => {
      try {
        const res = await fetchWithTimeout(
          `https://${domain}/.well-known/x402`,
          { method: "GET", headers: { "user-agent": UA } },
          Math.min(HTTP_TIMEOUT_MS, Math.max(1, hardDeadline - Date.now())),
        );
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const text = await readTextCapped(res, Math.max(1, hardDeadline - Date.now()));
        const { rails, payTo } = parseWellKnownX402(safeJsonParse(text));
        return { status: 200, rails, payTo };
      } catch {
        return null;
      }
    })(),
    (async (): Promise<LlmsTxtSurface | null> => {
      try {
        const res = await fetchWithTimeout(
          `https://${domain}/llms.txt`,
          { method: "GET", headers: { "user-agent": UA } },
          Math.min(HTTP_TIMEOUT_MS, Math.max(1, hardDeadline - Date.now())),
        );
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const text = await readTextCapped(res, Math.max(1, hardDeadline - Date.now()));
        return { status: 200, title: llmsTxtTitle(text) };
      } catch {
        return null;
      }
    })(),
    (async (): Promise<AgentsJsonSurface | null> => {
      try {
        const res = await fetchWithTimeout(
          `https://${domain}/agents.json`,
          { method: "GET", headers: { "user-agent": UA } },
          Math.min(HTTP_TIMEOUT_MS, Math.max(1, hardDeadline - Date.now())),
        );
        await res.body?.cancel().catch(() => undefined);
        return res.status === 200 ? { status: 200 } : null;
      } catch {
        return null;
      }
    })(),
    probeRoot(domain, hardDeadline),
  ]);
  if (Date.now() > hardDeadline + 1_000) {
    throw new DomainIntelError("timeout", `domain-intel exceeded its ${TOTAL_CAP_MS / 1000}s cap after the web phase`);
  }

  const { stopped_at_private_hop: _, ...web } = root;
  const x402Host = wellKnown !== null || llmsTxt !== null || agentsJson !== null;

  /* summary — one honest line about what was actually seen */
  const dnsBits = [
    `${dns.a.length} A`,
    `${dns.aaaa.length} AAAA`,
    `CNAME apex ${dns.cname.apex.length}/www ${dns.cname.www.length}`,
    `${dns.mx.length} MX`,
    `${dns.txt.length} TXT`,
    `${dns.ns.length} NS`,
  ].join(", ");
  const spfBit = dns.spf_pass ? "SPF published" : "no SPF";
  const dmarcBit = dns.dmarc_present ? "DMARC published" : "no DMARC";
  const surfaces = [
    wellKnown ? `.well-known/x402 (200, ${wellKnown.rails ?? "?"} rails${wellKnown.payTo ? `, payTo ${wellKnown.payTo.slice(0, 10)}…` : ""})` : null,
    llmsTxt ? `llms.txt (200, "${llmsTxt.title ?? "untitled"}")` : null,
    agentsJson ? "agents.json (200)" : null,
  ].filter(Boolean);
  const surfaceBit = surfaces.length > 0 ? surfaces.join("; ") : "no .well-known/x402, no llms.txt, no agents.json";
  const webBit =
    web.root_status === null
      ? `https root unreachable (no response inside ${HTTP_TIMEOUT_MS / 1000}s)`
      : `https root ${web.root_status}${web.redirect_chain.length > 0 ? `, ${web.redirect_chain.length} redirect hop(s) to ${web.final_url}` : " (no redirect)"}`;
  const tlsBit = web.https_ok ? "TLS: https worked" : "TLS: https did NOT complete";

  return {
    ok: true,
    sku: "domain-intel",
    domain,
    dns,
    x402_surfaces: {
      well_known_x402: wellKnown,
      llms_txt: llmsTxt,
      agents_json: agentsJson,
    },
    web,
    x402_host: x402Host,
    checked_at: new Date().toISOString(),
    summary: `${domain}: DNS ${dnsBits}; ${spfBit}, ${dmarcBit}. ${surfaceBit}. ${webBit}; ${tlsBit}.${root.stopped_at_private_hop ? " Redirect chain stopped at a private/blocked hop." : ""}`,
    disclosure: DOMAININTEL_DISCLOSURE,
  };
}

function safeJsonParse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
