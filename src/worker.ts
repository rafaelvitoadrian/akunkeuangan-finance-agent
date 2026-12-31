import { D1Store } from "@mastra/cloudflare-d1";
import { createAgentHandler } from "./handler.js";
import { modelConfig } from "./config.js";
import { createRuntime } from "./runtime.js";
import type { FinanceRuntime } from "./runtime.js";
import type { AgentEnv } from "./security.js";
import { databaseServices } from "./services.js";
import { configureTelemetry } from "./telemetry.js";
import { deleteOldConversations } from "./retention.js";

type WorkerEnv = AgentEnv & { DB: D1Database };
let current:
  { db: D1Database; config: string; runtime: FinanceRuntime } | undefined;
let stores:
  { db: D1Database; services: ReturnType<typeof databaseServices> } | undefined;

function openRuntime(env: WorkerEnv) {
  const model = modelConfig(env);
  const config = JSON.stringify(model);
  if (!current || current.db !== env.DB || current.config !== config) {
    const storage = new D1Store({
      id: "finance-memory",
      binding: env.DB,
      tablePrefix: "finance_",
    });
    current = { db: env.DB, config, runtime: createRuntime(storage, model) };
  }
  return current.runtime;
}

function openServices(env: WorkerEnv) {
  if (stores?.db !== env.DB)
    stores = { db: env.DB, services: databaseServices(env.DB, env) };
  return stores.services;
}

export default {
  fetch(request: Request, env: WorkerEnv, context: ExecutionContext) {
    configureTelemetry(env, "cloudflare");
    return createAgentHandler(env, {
      ...openServices(env),
      waitUntil: (work) => context.waitUntil(work),
      runtime: async () => {
        const { apiKey, model, baseURL } = modelConfig(env);
        if (!apiKey || !model || !baseURL)
          throw new Error("Model not configured");
        return openRuntime(env);
      },
    })(request);
  },
  /** Daily at 02:20 in Jakarta, see `triggers` in wrangler.jsonc. */
  async scheduled(_event: unknown, env: WorkerEnv) {
    const { memory, ready } = openRuntime(env);
    await ready;
    const { actions, attachments } = openServices(env);
    await deleteOldConversations(env, memory, actions, attachments);
  },
};
