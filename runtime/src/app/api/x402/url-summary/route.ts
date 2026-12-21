// Always-on host stub for url-summary — 24/7 real payment challenge;
// engine migration/activation pending (see @/lib/stub-route).
import { makeStubRoute } from "@/lib/stub-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const { GET, POST } = makeStubRoute("url-summary");
