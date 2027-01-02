import { agentEvent, diagnose } from "./diagnostics.js";

const HEALTHY_MS = 5 * 60_000;
const FAILED_MS = 60_000;

export type ModelHealth = {
  ok: boolean | null;
  code: string | null;
  checkedAt: number;
};

/** Tries the model itself, at most once per interval for all visitors, because
 * the result is public and every attempt costs provider quota. */
export function d1ModelHealth(db: D1Database) {
  return async (probe: () => Promise<void>): Promise<ModelHealth> => {
    const now = Date.now();
    const claimed = await db
      .prepare(
        `INSERT INTO agent_model_health(id, checked_at, ok, code) VALUES (1, ?, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at
        WHERE checked_at <= CASE WHEN ok = 1 THEN ? ELSE ? END RETURNING id`,
      )
      .bind(now, now - HEALTHY_MS, now - FAILED_MS)
      .first();
    if (claimed) {
      let code: string | null = null;
      try {
        await probe();
      } catch (error) {
        code = diagnose(error).code;
        agentEvent(true, "health", "model.unhealthy", "provider", error);
      }
      await db
        .prepare("UPDATE agent_model_health SET ok = ?, code = ? WHERE id = 1")
        .bind(Number(!code), code)
        .run();
    }
    const row = await db
      .prepare("SELECT checked_at, ok, code FROM agent_model_health WHERE id = 1")
      .first<{ checked_at: number; ok: number | null; code: string | null }>();
    return {
      ok: row?.ok == null ? null : row.ok === 1,
      code: row?.code ?? null,
      checkedAt: row?.checked_at ?? now,
    };
  };
}
