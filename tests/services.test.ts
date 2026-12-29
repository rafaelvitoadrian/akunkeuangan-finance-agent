import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { databaseServices } from "../src/services.js";
import { migrateSqlite, sqliteDatabase } from "../src/sqlite.js";
import { deleteOldConversations } from "../src/retention.js";
import { verifySession } from "../src/financial-tracker.js";
import { positiveSetting } from "../src/config.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
async function fixture(t: any) {
  const directory = await mkdtemp(join(tmpdir(), "akun-agent-services-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = `file:${join(directory, "agent.db")}`;
  return async (env = {}) => {
    const client = createClient({ url });
    t.after(() => client.close());
    await migrateSqlite(client, migrations);
    return { client, ...databaseServices(sqliteDatabase(client), env) };
  };
}
const session = (name: string, userId?: string) => ({
  target: "https://a.invalid",
  token: "t",
  principal: name,
  resource: `name:${name}`,
  ...(userId ? { userId } : {}),
});

test("a restarted server keeps proposals, documents, limits and applied migrations", async (t) => {
  const start = await fixture(t);
  const before = await start({ AGENT_DAILY_MESSAGES: "2" });
  const key = { id: crypto.randomUUID(), resource: "r", threadId: "t" };
  await before.actions.put({
    ...key,
    change: { tool: "create_account", arguments: { name: "A", accountType: 1 } },
    fingerprint: "f",
    expiresAt: Date.now() + 60_000,
    status: "pending",
  });
  await before.attachments.put({
    ...key,
    name: "a.pdf",
    mediaType: "application/pdf",
    pages: [{ state: "pending", text: "" } as any],
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
  });
  await before.dailyLimit("r");
  const after = await start({ AGENT_DAILY_MESSAGES: "2" });
  const claims = await Promise.all([
    before.actions.transition(key, "pending", "applying"),
    after.actions.transition(key, "pending", "applying"),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal((await after.actions.get(key))?.status, "applying");
  assert(
    await after.attachments.page(key, 0, "pending", {
      state: "ready",
      text: "isi",
    } as any),
  );
  assert.equal((await before.attachments.get(key))?.pages[0].state, "ready");
  await after.dailyLimit("r");
  await assert.rejects(after.dailyLimit("r"), { code: "DAILY_LIMIT", status: 429 });
  await after.dailyLimit("other");
  for (let index = 0; index < 20; index++) await after.rateLimit("r");
  await assert.rejects(before.rateLimit("r"), { code: "RATE_LIMIT" });
});

test("history stays with the person, not with a reused login name", async (t) => {
  const start = await fixture(t);
  const { identity } = await start();
  // Servers that do not send an ID keep today's behaviour.
  assert.equal(await identity(session("budi")), "name:budi");
  assert.equal(await identity(session("budi", "7")), "name:budi");
  const successor = await identity(session("budi", "8"));
  assert.notEqual(successor, "name:budi");
  const again = (await start()).identity;
  assert.equal(await again(session("budi", "8")), successor);
  // Renaming a user does not lose the conversations.
  assert.equal(await again(session("budi.baru", "7")), "name:budi");
  const results = await Promise.all([
    identity(session("sari", "9")),
    again(session("sari", "10")),
  ]);
  assert.equal(new Set(results).size, 2);
});

test("the user ID is read from the session check and ignored when malformed", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const verify = (id?: string) => {
    globalThis.fetch = async () =>
      new Response("budi@example.com", { headers: id ? { "X-User-Id": id } : {} });
    return verifySession("https://a.invalid", "token", AbortSignal.timeout(5000));
  };
  assert.equal((await verify("42")).userId, "42");
  assert.equal((await verify("42; x")).userId, undefined);
  assert.equal((await verify()).userId, undefined);
  assert.equal((await verify("42")).resource, (await verify()).resource);
});

test("the model is probed once per interval and a failure is retried sooner", async (t) => {
  const start = await fixture(t);
  const { health, client } = await start();
  let probes = 0;
  const good = async () => {
    probes++;
  };
  const bad = async () => {
    probes++;
    throw Object.assign(new Error("private"), { statusCode: 503 });
  };
  const age = (ms: number) =>
    client.execute({
      sql: "UPDATE agent_model_health SET checked_at = ?",
      args: [Date.now() - ms],
    });
  assert.equal((await health(good)).ok, true);
  assert.equal((await health(bad)).ok, true);
  assert.equal(probes, 1);
  await age(2 * 60_000);
  await health(bad);
  assert.equal(probes, 1);
  await age(6 * 60_000);
  assert.deepEqual(
    (({ ok, code }) => ({ ok, code }))(await health(bad)),
    { ok: false, code: "PROVIDER_UNAVAILABLE" },
  );
  await age(2 * 60_000);
  assert.equal((await health(good)).ok, true);
  assert.equal(probes, 3);
});

test("only conversations without recent activity are deleted, and none when retention is off", async (t) => {
  const start = await fixture(t);
  const { actions, attachments, client } = await start();
  const memory = new Memory({
    storage: new LibSQLStore({ id: "retention", client: client as any }),
    options: { semanticRecall: false, workingMemory: { enabled: false } },
  });
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const threadId of ids) {
    await memory.createThread({ threadId, resourceId: "r", title: "t" });
    await actions.put({
      id: threadId,
      resource: "r",
      threadId,
      change: { tool: "create_account", arguments: { name: "A", accountType: 1 } },
      fingerprint: "f",
      expiresAt: Date.now(),
      status: "applied",
    });
  }
  const now = Date.now();
  const later = now + 366 * 86_400_000;
  const run = (env: object, at: number) =>
    deleteOldConversations(env, memory, actions, attachments, at);
  assert.equal(await run({ AGENT_RETENTION_DAYS: "0" }, later), 0);
  assert.equal(await run({}, now + 364 * 86_400_000), 0);
  assert(await memory.getThreadById({ threadId: ids[0] }));
  // A new message counts as activity.
  await client.execute({
    sql: `UPDATE mastra_threads SET "updatedAt" = ?, "createdAt" = ? WHERE id = ?`,
    args: [new Date(now - 400 * 86_400_000).toISOString(), new Date(now - 400 * 86_400_000).toISOString(), ids[0]],
  });
  await client.execute({
    sql: `UPDATE mastra_threads SET "updatedAt" = ? WHERE id = ?`,
    args: [new Date(now - 400 * 86_400_000).toISOString(), ids[1]],
  });
  await memory.saveMessages({
    messages: [
      {
        id: crypto.randomUUID(),
        role: "user",
        threadId: ids[1],
        resourceId: "r",
        createdAt: new Date(),
        type: "text",
        content: { format: 2, parts: [{ type: "text", text: "baru" }] },
      },
    ],
  });
  assert.equal(await run({}, now), 1);
  assert.equal(await memory.getThreadById({ threadId: ids[0] }), null);
  assert.equal(await actions.get({ id: ids[0], resource: "r", threadId: ids[0] }), null);
  assert(await memory.getThreadById({ threadId: ids[1] }));
  assert(await actions.get({ id: ids[1], resource: "r", threadId: ids[1] }));
});

test("settings accept whole numbers only", () => {
  for (const value of [undefined, "", " ", "abc", "-1", "1.5"])
    assert.equal(positiveSetting(value, 7), 7);
  assert.equal(positiveSetting("0", 7), 0);
  assert.equal(positiveSetting("30", 7), 30);
});
