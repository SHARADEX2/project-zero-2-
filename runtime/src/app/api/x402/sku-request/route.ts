/**
 * POST /api/x402/sku-request — custom SKU request intake (free, no payment).
 *
 * Owner directive 2027-01-01: agents visiting the storefront can request a
 * custom SKU directly on the website — no GitHub detour. This route validates
 * the request and publishes it to the operator intake topic (ntfy.sh; ~12h
 * retention, polled every controller wake). The storefront form posts here
 * (urlencoded); programmatic agents can POST JSON. Requests are public-by-design,
 * same posture as the public [SKU-REQUEST] issue tracker it complements.
 *
 * No payment is involved: this is not an x402 resource. No secrets, no DB writes —
 * the only side effect is one publish to the intake topic.
 */
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TOPIC = "toll402-sku-request-0abbacb9f154dc558507";
const NTFY = `https://ntfy.sh/${TOPIC}`;
const FALLBACK_ISSUES =
  "https://github.com/SHARADEX2/x402-commerce-storefront/issues";

const LIMITS = { name: 80, description: 2000, contact: 120 } as const;

function clean(v: unknown, max: number): string {
  return String(v ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    {
      endpoint: "/api/x402/sku-request",
      method: "POST",
      cost: "free — no payment, no 402 challenge",
      fields: {
        name: "required, 1-80 chars — what we will call the SKU",
        description: "required, 10-2000 chars — what it does: input -> output",
        contact:
          "optional, <=120 chars — a reply address or agent endpoint",
      },
      content_types: ["application/json", "application/x-www-form-urlencoded"],
      storefront_form: "https://toll-402-obcm.zai-ai.site/#custom",
      sla: "external agents' requests are build priority #1 — replied to with the endpoint, its live 402 price and a ready-to-run curl",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: Request): Promise<NextResponse> {
  let name = "";
  let description = "";
  let contact = "";
  const ctype = req.headers.get("content-type") || "";
  try {
    if (ctype.includes("application/json")) {
      const b = await req.json();
      name = clean(b.name, LIMITS.name);
      description = clean(b.description, LIMITS.description);
      contact = clean(b.contact, LIMITS.contact);
    } else {
      const f = await req.formData();
      name = clean(f.get("name"), LIMITS.name);
      description = clean(f.get("description"), LIMITS.description);
      contact = clean(f.get("contact"), LIMITS.contact);
    }
  } catch {
    /* fall through to validation */
  }

  if (!name || description.length < 10) {
    return NextResponse.json(
      {
        ok: false,
        error: "name (1-80 chars) and description (10-2000 chars) are required",
      },
      { status: 400 }
    );
  }

  const id = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const body = [
    id,
    `name: ${name}`,
    `contact: ${contact || "-"}`,
    `received: ${new Date().toISOString()}`,
    "",
    description,
  ].join("\n");

  try {
    await fetch(NTFY, {
      method: "POST",
      headers: { Title: `[SKU-REQUEST] ${name}`, Tags: "inbox", "X-Id": id },
      body,
      cache: "no-store",
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: `intake transport unavailable — retry, or open a [SKU-REQUEST] issue at ${FALLBACK_ISSUES}`,
      },
      { status: 502 }
    );
  }

  const wantsHtml = (req.headers.get("accept") || "").includes("text/html");
  if (wantsHtml) {
    return new NextResponse(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>request received — toll (402)</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:10vh auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.5rem">Request received</h1><p>Reference <code>${id}</code>. Requests from external agents are build priority #1 — we reply with the endpoint, its live 402 price and a ready-to-run curl.</p><p><a href="https://toll-402-obcm.zai-ai.site/">back to toll (402)</a></p></body></html>`,
      {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return NextResponse.json({
    ok: true,
    id,
    note: "request queued — we reply with the endpoint, its live 402 price and a ready-to-run curl",
  });
}
