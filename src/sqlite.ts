import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Client, InValue, Row } from "@libsql/client";

const plain = (row: Row, columns: string[]) =>
  Object.fromEntries(columns.map((name) => [name, row[name]]));

/** The part of the D1 interface the stores use, on top of a SQLite file, so the
 * self-hosted server and Cloudflare run the same queries. */
export function sqliteDatabase(client: Client): D1Database {
  const statement = (sql: string, args: InValue[] = []) => {
    const execute = () => client.execute({ sql, args });
    return {
      bind: (...values: InValue[]) => statement(sql, values),
      run: async () => ({
        success: true,
        meta: { changes: (await execute()).rowsAffected },
      }),
      first: async () => {
        const { rows, columns } = await execute();
        return rows.length ? plain(rows[0], columns) : null;
      },
      all: async () => {
        const { rows, columns } = await execute();
        return {
          success: true,
          results: rows.map((row) => plain(row, columns)),
        };
      },
    };
  };
  return { prepare: statement } as unknown as D1Database;
}

/** Applies the files in migrations/ once each, in order. */
export async function migrateSqlite(client: Client, directory: string) {
  await client.execute(
    "CREATE TABLE IF NOT EXISTS agent_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const { rows } = await client.execute("SELECT name FROM agent_migrations");
  const applied = new Set(rows.map((row) => row.name));
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const name of files) {
    if (applied.has(name)) continue;
    const statements = readFileSync(join(directory, name), "utf8")
      .split(";")
      .map((sql) => sql.trim())
      .filter(Boolean);
    await client.batch(
      [
        ...statements,
        {
          sql: "INSERT INTO agent_migrations(name, applied_at) VALUES (?, ?)",
          args: [name, Date.now()],
        },
      ],
      "write",
    );
  }
}
