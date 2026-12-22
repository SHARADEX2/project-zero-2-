/**
 * page-read engine (13th SKU, s367-us — owner directive "build every potential
 * SKUs right now with top quality"). POST /api/x402/page-read
 *   Body: { "url": http(s) URL (required),
 *           "max_chars": 1000..24000 (optional, default 12000) }
 *
 * RAW page text extraction — the scraping half of the market's #1 demand lane
 * (search + scrape = 42-48% of all paid x402 calls; s366 market analysis).
 * Deliberately NO LLM summarization (that's url-digest/qa-answer): the product
 * is the page's own text, cleaned of scripts/markup, in the caller's size
 * budget. Agents buy "eyes on a page" without running a headless browser.
 *
 * HONESTY CONTRACT: text is extracted from the live page at call time; the
 * response states exactly how many chars were returned and whether it was
 * truncated at the caller's max_chars. Pages with <200 chars of extractable
 * text return a 502 (never charged) — charging for an effectively empty page
 * would be dishonest. Private/loopback/forbidden hosts are refused (SSRF
 * guard reused from page-fetch).
 */
import { BriefEngineError } from "@/lib/research-brief";
import { fetchPageText, isForbiddenHost, safeHttpUrl } from "@/lib/page-fetch";

export interface PageReadInput {
  url: string;
  maxChars: number;
}

export interface PageReadResult {
  ok: true;
  url: string;
  title: string;
  published_time: string | null;
  text: string;
  chars: number;
  truncated: boolean;
  generated_at: string;
  disclosure: string;
}

/**
 * Engine-level error (own stage set; see WebSearchEngineError note). Routes map
 * stage==="timeout" to a never-charged 504, everything else to 502.
 */
export class PageReadEngineError extends Error {
  constructor(
    public stage: "timeout" | "invalid_url" | "forbidden_host" | "read",
    message: string,
  ) {
    super(message);
    this.name = "PageReadEngineError";
  }
}

export async function generatePageRead(
  input: PageReadInput,
  deadline: number,
): Promise<PageReadResult> {
  if (Date.now() > deadline) throw new PageReadEngineError("timeout", "deadline before read");

  const parsed = safeHttpUrl(input.url);
  if (!parsed) {
    throw new PageReadEngineError("invalid_url", "url must be a public http(s) URL");
  }
  if (isForbiddenHost(parsed.hostname)) {
    throw new PageReadEngineError("forbidden_host", "private/loopback/forbidden hosts are refused");
  }

  // fetchPageText already enforces: public URL fetch via page_reader, script/
  // markup stripping, >=200 chars of real text, truncation flag at maxChars,
  // and its own 20s per-read timeout + deadline checks (BriefEngineError on
  // either). No outer race needed — just stage-remap for a clear error body.
  let page;
  try {
    page = await fetchPageText(input.url, deadline, input.maxChars);
  } catch (e) {
    if (e instanceof BriefEngineError) {
      // read / timeout from the shared primitive — remap stage for clarity
      throw new PageReadEngineError(e.stage === "timeout" ? "timeout" : "read", e.message ?? "page read failed");
    }
    throw new PageReadEngineError("read", `page read failed: ${String(e).slice(0, 120)}`);
  }

  return {
    ok: true,
    url: input.url,
    title: page.title,
    published_time: page.publishedTime,
    text: page.text,
    chars: page.text.length,
    truncated: page.truncated,
    generated_at: new Date().toISOString(),
    disclosure:
      "Text extracted from the live page at the provided URL at call time (markup/scripts stripped by the extraction pipeline; nothing added). truncated=true means the page's text exceeded your max_chars and only the first max_chars were returned. published_time is the page's own declared date when present, else null.",
  };
}
