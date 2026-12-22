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
 *
 * s430 multi-provider support: gateways other than the z.ai default —
 * Google AI Studio's OpenAI-compat layer, OpenAI, OpenRouter, Groq —
 * REQUIRE an explicit model on every chat request (verified live Dec 23:
 * generativelanguage.googleapis.com/v1beta/openai/chat/completions returns
 * 400 "model is not specified" when the body omits one). Our engines omit
 * the model because the z.ai gateway fills a default. When AI_MODEL is set,
 * it is injected into every chat.completions body that omits a model, so any
 * OpenAI-compatible provider can serve the chat-tier engines, e.g.:
 *   AI_BASE_URL = https://generativelanguage.googleapis.com/v1beta/openai
 *   AI_API_KEY  = <AI Studio key>   AI_MODEL = gemini-2.5-flash
 */
import ZAIReal from "z-ai-web-dev-sdk";
import type { CreateChatCompletionBody } from "z-ai-web-dev-sdk";

type ZAIInstance = InstanceType<typeof ZAIReal>;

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

export default {
  create: async (): Promise<ZAIInstance> => {
    const baseUrl = process.env.AI_BASE_URL?.trim();
    const apiKey = process.env.AI_API_KEY?.trim();
    if (baseUrl && apiKey) {
      return withModelDefault(
        new ZAIReal({ baseUrl, apiKey } as never) as unknown as ZAIInstance
      );
    }
    return ZAIReal.create();
  },
};
