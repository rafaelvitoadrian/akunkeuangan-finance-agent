import legacyGateway from "../vendor/ai.js";
import type { AgentEnv } from "./security.js";

/** A whole number from the environment; 0 switches the limit off. */
export function positiveSetting(value: unknown, fallback: number) {
  const number = Number(value);
  return value != null &&
    String(value).trim() !== "" &&
    Number.isSafeInteger(number) &&
    number >= 0
    ? number
    : fallback;
}

export function modelConfig(env: AgentEnv, envFile = "/nonexistent/ai.env") {
  const values: Record<string, any> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("ai.")) values[key] = value;
    if (key.startsWith("AKUN_AI_"))
      values[
        `ai.${key.slice(8).toLowerCase().replaceAll("__", "-").replaceAll("_", ".")}`
      ] = value;
  }
  const cfg = legacyGateway.buildAiConfig({
    envFile,
    env: values,
    log: () => {},
  });
  const provider = cfg.provider === "custom" ? cfg.custom : cfg.ninerouter;
  return {
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    model:
      cfg.provider === "custom" ? cfg.custom.model : cfg.ninerouter.models[0],
    path: provider.path,
    visionModel: env.AGENT_VISION_MODEL || undefined,
    // Used when the main model fails. Same provider unless told otherwise.
    fallback: env.AGENT_FALLBACK_MODEL
      ? {
          model: String(env.AGENT_FALLBACK_MODEL),
          baseURL: String(env.AGENT_FALLBACK_BASE_URL || provider.baseUrl),
          apiKey: String(env.AGENT_FALLBACK_API_KEY || provider.apiKey),
        }
      : undefined,
  };
}
