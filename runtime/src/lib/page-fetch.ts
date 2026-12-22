/**
 * page-fetch (s352-user-session, owner directive "increase to 10 from 4") — shared
 * single-URL reading helper for the URL-input SKU family (url-digest, data-extract,
 * qa-answer). Wraps the same `page_reader` function the flagship engines use, with
 * an SSRF guard (private/loopback hosts refused before any fetch) and the same
 * html→text stripping shape.
 *
 * Honesty contract: text returned is the page's own extracted text (truncated to
 * `maxChars`, disclosure states that); title/publishedTime come from the reader.
 */
import zaiHost from "@/lib/zai";
import { BriefEngineError, withTimeout } from "@/lib/research-brief";

export interface PageText {
  url: string;
  title: string;
  publishedTime: string | null;
  text: string;
  truncated: boolean;
}

const READ_TIMEOUT_MS = 20_000;

/** Private/loopback/ link-local host guard — refuses before any fetch (SSRF hygiene). */
export function isForbiddenHost(hostname: string): boolean {
  const h = hostname.toLowerCase().trim();
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
  if (h === "::1" || h === "[::1]") return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^0\./.test(h)) return true;
  return false;
}

/** Parse + validate an http(s) URL; returns null when unusable or forbidden. */
export function safeHttpUrl(raw: string): URL | null {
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

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalize whitespace for verbatim-quote validation (folding all runs to one space). */
export function normalizeWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * True when `quote` appears verbatim in `pageText` (whitespace-insensitive).
 * Engines use this to enforce that quoted evidence is real, never invented.
 */
export function isVerbatimQuote(quote: string, pageText: string): boolean {
  const q = normalizeWs(quote);
  if (q.length < 8) return false;
  return normalizeWs(pageText).includes(q);
}

/** Fetch one page's text via the platform reader. Throws BriefEngineError on failure. */
export async function fetchPageText(
  url: string,
  deadline: number,
  maxChars = 12_000,
): Promise<PageText> {
  if (Date.now() > deadline) throw new BriefEngineError("timeout", "deadline before read");
  const zai = await zaiHost.create();
  try {
    const res = (await withTimeout(
      zai.functions.invoke("page_reader" as never, { url } as never) as never,
      READ_TIMEOUT_MS,
      "read",
    )) as unknown as {
      data?: { title?: string; html?: string; publishedTime?: string };
    };
    const text = htmlToText(res?.data?.html ?? "");
    if (text.length < 200) {
      throw new BriefEngineError("read", "page text too thin (>=200 chars required)");
    }
    const truncated = text.length > maxChars;
    return {
      url,
      title: (res?.data?.title ?? "").slice(0, 200),
      publishedTime: res?.data?.publishedTime ?? null,
      text: truncated ? text.slice(0, maxChars) : text,
      truncated,
    };
  } catch (e) {
    if (e instanceof BriefEngineError) throw e;
    throw new BriefEngineError("read", "page_reader failed");
  }
}
