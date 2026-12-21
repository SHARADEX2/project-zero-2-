// Always-on host stub for buyer-spend-report — 24/7 real payment challenge;
// engine migration/activation pending (see @/lib/stub-route).
import { makeStubRoute } from "@/lib/stub-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const { GET, POST } = makeStubRoute("buyer-spend-report");
