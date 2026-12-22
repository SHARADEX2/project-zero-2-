/**
 * Env-aware wrapper for z-ai-web-dev-sdk (always-on host, s424).
 *
 * On the platform sandbox the SDK auto-loads .z-ai-config; an external host
 * (Vercel) has no such file, so the AI plane is enabled by two project env
 * vars instead:
 *   AI_BASE_URL - OpenAI-compatible base URL of the AI gateway
 *   AI_API_KEY  - bearer key for that gateway
 * When both are set, engine calls run 24/7 on this host. When they are not
 * set, engines fail BEFORE settlement (settle-after-success) — the buyer is
 * never charged and the route returns an honest upstream_failed error.
 *
 * s430 multi-provider chat: gateways other than the z.ai default — Google AI
 * Studio's OpenAI-compat layer, OpenAI, OpenRouter, Groq — REQUIRE an explicit
 * model on every chat request (verified live Dec 23: generativelanguage.
 * googleapis.com/v1beta/openai/chat/completions returns 400 "model is not
 * specified" when the body omits one). Our engines omit the model because the
 * z.ai gateway fills a default. When AI_MODEL is set, it is injected into
 * every chat.completions body that omits a model, so any OpenAI-compatible
 * provider can serve the chat-tier engines, e.g.:
 *   AI_BASE_URL = https://generativelanguage.googleapis.com/v1beta/openai
 *   AI_API_KEY  = <AI Studio key>   AI_MODEL = gemini-2.5-flash
 *
 * s431 gateway adapters (engine migration):
 *   - web_search (NA-199): the SDK platform path /functions/invoke is NOT
 *     served by the z.ai public API, which instead exposes POST /web_search
 *     (Tool API: {search_engine:"search-prime", search_query, count} →
 *     {search_result:[{title,content,link,publish_date,icon}]}, docs.z.ai).
 *     Mapped onto the SDK's SearchFunctionResultItem shape
 *     ({url,name,snippet,host_name,rank,date,favicon}) so the flagship search
 *     engines run unchanged against AI_BASE_URL=https://api.z.ai/api/paas/v4.
 *   - page_reader: reimplemented as a direct SSRF-guarded fetch (no platform,
 *     no gateway, no credentials) returning the SDK PageReaderFunctionResult
 *     shape ({code,data:{html,title,publishedTime,url,usage},meta,status}) —
 *     so page-read/url-summary/data-extract/qa-answer/url-digest read pages
 *     on ANY host, and page-read needs NO AI gateway at all.
 *   - no-env synthetic instance: when AI_BASE_URL/AI_API_KEY are absent the
 *     wrapper returns an instance whose page_reader WORKS (fetch-based) and
 *     whose chat/web_search calls reject engine_not_on_host — honest 502/503
 *     before settlement, page-read still delivers.
 */
import ZAIReal from "z-ai-web-dev-sdk";
import type { CreateChatCompletionBody } from "z-ai-web-dev-sdk";

type ZAIInstance = InstanceType<typeof ZAIReal>;

const ENGINE_OFF_HOST =
  "engine_not_on_host: AI_BASE_URL + AI_API_KEY are not set on this host";

/* ---------------------------------------------------------- SSRF guard */

/** Private/loopback/link-local host guard — refuses before any fetch. */
function isForbiddenHost(hostname: string): boolean {
  const h = hostname.toLowerCase().trim();
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
  if (h === "::1" || h === "[::1]") return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3\d)\./.test(h)) return true;
  if (/^0\./.test(h)) return true;
  return false;
}

function safeHttpUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (isForbiddenHost(u.hostname)) return null;
  return u;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/* ------------------------------------------------- fetch-based page_reader */

async function fetchPageReader(url: string): Promise<unknown> {
  const u = safeHttpUrl(url);
  if (!u) throw new Error("page_reader: invalid or forbidden url");
  const res = await fetch(u, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (compatible; toll402-reader/1.0; +https://x402-api-psi.vercel.app)",
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  const html = await res.text();
  const title =
    /<title[^>]*>([^<]{0,400})<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  const published =
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    )?.[1] ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i.exec(
      html,
    )?.[1] ??
    "";
  return {
    code: res.ok ? 0 : 1,
    data: {
      html,
      title,
      publishedTime: published,
      url: res.url,
      usage: { tokens: 0 },
    },
    meta: { usage: { tokens: 0 } },
    status: res.status,
  };
}

/* --------------------------------------------------- z.ai public web_search */

interface ZaiSearchItem {
  title?: string;
  content?: string;
  link?: string;
  publish_date?: string;
  icon?: string;
}

async function zaiPublicWebSearch(
  baseUrl: string,
  apiKey: string,
  args: { query?: string; num?: number },
): Promise<unknown> {
  const q = String(args.query ?? "").slice(0, 400);
  if (!q) throw new Error("web_search: empty query");
  const count = Math.min(50, Math.max(1, Math.floor(args.num ?? 10)));
  const r = await fetch(`${baseUrl.replace(/\/+$/, "")}/web_search`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      "accept-language": "en-US,en",
    },
    body: JSON.stringify({
      search_engine: "search-prime",
      search_query: q,
      count,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`web_search upstream ${r.status}`);
  const j = (await r.json()) as { search_result?: ZaiSearchItem[] };
  return (j.search_result ?? []).map((it, i) => ({
    url: it.link ?? "",
    name: it.title ?? "",
    snippet: it.content ?? "",
    host_name: hostOf(it.link ?? ""),
    rank: i + 1,
    date: it.publish_date ?? "",
    favicon: it.icon ?? "",
  }));
}

/* ----------------------------------------------------------- instance shims */

/** Inject AI_MODEL into chat bodies that omit a model (s430). */
function withModelDefault(zai: ZAIInstance): ZAIInstance {
  const model = process.env.AI_MODEL?.trim();
  if (!model) return zai;
  const original = zai.chat.completions.create.bind(zai.chat.completions);
  zai.chat.completions.create = (body: CreateChatCompletionBody) =>
    original(
      body && typeof body === "object" && !body.model ? { ...body, model } : body
    );
  return zai;
}

/** Replace the platform-only /functions/invoke path with gateway adapters. */
function withFunctionAdapters(
  zai: ZAIInstance,
  baseUrl: string | null,
  apiKey: string | null
): ZAIInstance {
  zai.functions = {
    invoke: async (name: string, args: Record<string, unknown>) => {
      if (name === "page_reader") {
        return fetchPageReader(String((args as { url?: string })?.url ?? ""));
      }
      if (name === "web_search") {
        if (!baseUrl || !apiKey) throw new Error(ENGINE_OFF_HOST);
        return zaiPublicWebSearch(baseUrl, apiKey, args as { query?: string; num?: number });
      }
      throw new Error(`function ${name} not supported by the gateway adapter`);
    },
  } as never;
  return zai;
}

/**
 * Synthetic instance for the no-gateway state: page_reader works (fetch),
 * everything else rejects engine_not_on_host before settlement.
 */
function engineOffHostInstance(): ZAIInstance {
  const z = new ZAIReal({
    baseUrl: "http://engine-not-on-host.invalid",
    apiKey: "unset",
  } as never) as unknown as ZAIInstance;
  z.chat.completions.create = (() => {
    throw new Error(ENGINE_OFF_HOST);
  }) as never;
  return withFunctionAdapters(z, null, null);
}

export default {
  create: async (): Promise<ZAIInstance> => {
    const baseUrl = process.env.AI_BASE_URL?.trim() ?? null;
    const apiKey = process.env.AI_API_KEY?.trim() ?? null;
    if (baseUrl && apiKey) {
      const zai = new ZAIReal({ baseUrl, apiKey } as never) as unknown as ZAIInstance;
      return withFunctionAdapters(withModelDefault(zai), baseUrl, apiKey);
    }
    // No gateway configured: page_reader still works (fetch-based), chat and
    // web_search fail honestly BEFORE settlement — the buyer is never charged.
    return engineOffHostInstance();
  },
};
