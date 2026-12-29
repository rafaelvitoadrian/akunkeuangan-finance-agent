import type { AgentEnv } from "./security.js";
import { d1DailyLimiter, d1RateLimiter } from "./security.js";
import { d1FinanceActions } from "./finance-actions.js";
import { d1Attachments } from "./attachment-store.js";
import { d1Identities } from "./identity.js";
import { d1ModelHealth } from "./health.js";
import { positiveSetting } from "./config.js";

/** Everything that keeps its state in the database, for D1 and SQLite alike. */
export function databaseServices(db: D1Database, env: AgentEnv) {
  return {
    rateLimit: d1RateLimiter(db),
    dailyLimit: d1DailyLimiter(
      db,
      positiveSetting(env.AGENT_DAILY_MESSAGES, 200),
      env.AGENT_TIMEZONE || undefined,
    ),
    identity: d1Identities(db),
    health: d1ModelHealth(db),
    actions: d1FinanceActions(db),
    attachments: d1Attachments(db),
  };
}
