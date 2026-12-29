import { digestText, type FinanceSession } from "./financial-tracker.js";

/** Chooses whose history a session opens. History was keyed by login name; when
 * the server sends a permanent user ID, the first user seen with a name keeps
 * its history, and a later user of the same name starts with an empty one. */
export type ResolveIdentity = (session: FinanceSession) => Promise<string>;

export function d1Identities(db: D1Database): ResolveIdentity {
  // A stored link never changes, so it is safe to remember.
  const known = new Map<string, string>();
  return async (session) => {
    if (!session.userId) return session.resource;
    const identity = await digestText(
      `user\0${session.target}\0${session.userId}`,
    );
    const cached = known.get(identity);
    if (cached) return cached;
    const find = () =>
      db
        .prepare("SELECT resource FROM agent_identities WHERE identity = ?")
        .bind(identity)
        .first<{ resource: string }>();
    let row = await find();
    for (const resource of [session.resource, identity]) {
      if (row) break;
      // Ignored when another user already holds the resource.
      await db
        .prepare(
          "INSERT OR IGNORE INTO agent_identities(identity, resource) VALUES (?, ?)",
        )
        .bind(identity, resource)
        .run();
      row = await find();
    }
    if (!row) throw new Error("Identity could not be stored");
    if (known.size >= 1_000) known.clear();
    known.set(identity, row.resource);
    return row.resource;
  };
}
