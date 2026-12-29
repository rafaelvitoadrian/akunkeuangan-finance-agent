import { readFileSync, readdirSync } from "node:fs";

/** Applies every migration to a local D1 database. */
export async function migrate(db: any) {
  const directory = new URL("../../migrations/", import.meta.url);
  for (const name of readdirSync(directory).sort())
    for (const sql of readFileSync(new URL(name, directory), "utf8").split(";"))
      if (sql.trim()) await db.prepare(sql).run();
}
