/**
 * Env-aware wrapper for z-ai-web-dev-sdk (always-on host, s424).
 *
 * On the platform sandbox the SDK auto-loads .z-ai-config; an external host
 * (Vercel) has no such file, so the AI plane is enabled by two project env
 * vars instead:
 *   AI_BASE_URL - OpenAI-compatible base URL of the AI gateway
 *   AI_API_KEY  - bearer key for that gateway
 * When both are set, engine calls run 24/7 on this host. When they are not
 * set, ZAI.create() falls through to the default loader and engines fail
 * BEFORE settlement (settle-after-success) — the buyer is never charged and
 * the route returns an honest upstream_failed error.
 */
import ZAIReal from "z-ai-web-dev-sdk";

type ZAIInstance = InstanceType<typeof ZAIReal>;

export default {
  create: async (): Promise<ZAIInstance> => {
    const baseUrl = process.env.AI_BASE_URL?.trim();
    const apiKey = process.env.AI_API_KEY?.trim();
    if (baseUrl && apiKey) {
      return new ZAIReal({ baseUrl, apiKey } as never) as unknown as ZAIInstance;
    }
    return ZAIReal.create();
  },
};
