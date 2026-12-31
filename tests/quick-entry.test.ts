import test from "node:test";
import assert from "node:assert/strict";
import { LibSQLStore } from "@mastra/libsql";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { createAgentHandler } from "../src/handler.js";
import { createRuntime } from "../src/runtime.js";
import { calendarDay, localRateLimiter } from "../src/security.js";
import { spendingSummary } from "../src/tools.js";
import { AgentError } from "../src/errors.js";

const env = {
  AGENT_ENABLED: "true",
  AGENT_ALLOWED_BACKENDS: "https://backend.invalid",
  AGENT_TIMEZONE: "Asia/Jakarta",
};
const today = calendarDay("Asia/Jakarta");
const categories = [
  { id: 12, category_name: "Minuman", category_type: 2 },
  { id: 13, category_name: "Gaji", category_type: 1 },
];

function fixture(answer: string, permissions: any = { "ai chatbot": 2, transaction: 2 }) {
  const calls = { model: 0, counted: 0, system: "", text: "" };
  const handler = createAgentHandler(env, {
    runtime: async () =>
      ({
        ready: Promise.resolve(),
        ask: async (system: string, text: string) => {
          Object.assign(calls, { system, text, model: calls.model + 1 });
          return answer;
        },
      }) as any,
    rateLimit: localRateLimiter(),
    dailyLimit: async () => void calls.counted++,
    verify: async (target, token) => ({ target, token, principal: "p", resource: "r" }),
    permissions: async () => permissions,
    client: () =>
      ({
        accounts: async () => [{ id: 1, name: "Utama" }],
        categories: async (id: number) => {
          if (id !== 1) throw new AgentError(403, "ACCOUNT_FORBIDDEN", "Bukan milik sesi ini.");
          return categories;
        },
      }) as any,
  });
  const send = async (body: unknown, method = "POST") => {
    const response = await handler(
      new Request("https://app.invalid/__akun/agent/quick-entry", {
        method,
        headers: {
          Authorization: "Bearer secret-session",
          "x-akun-target": "https://backend.invalid",
          "Content-Type": "application/json",
        },
        ...(method === "POST" && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  return { send, calls };
}
const item = (values: object) => ({ name: "Kopi", amount: 25000, type: 2, categoryId: 12, date: "2026-10-03", ...values });

test("a sentence becomes transactions to review, limited to the account's categories", async () => {
  const { send, calls } = fixture(
    `Berikut hasilnya:\n\`\`\`json\n${JSON.stringify({
      items: [
        item({}),
        item({ name: "Parkir", amount: 5000, categoryId: 99, date: "2026-02-30" }),
        item({ name: "Bonus", type: 1, categoryId: 12, date: null }),
      ],
    })}\n\`\`\``,
  );
  const { status, body } = await send({ accountId: 1, text: "kopi 25 ribu, parkir 5 ribu, bonus" });
  assert.equal(status, 200);
  assert.deepEqual(body.items, [
    item({}),
    { name: "Parkir", amount: 5000, type: 2, categoryId: null, date: today },
    { name: "Bonus", amount: 25000, type: 1, categoryId: null, date: today },
  ]);
  assert.equal(calls.counted, 1);
  assert.equal(calls.text, "kopi 25 ribu, parkir 5 ribu, bonus");
  assert.match(calls.system, new RegExp(`Hari ini ${today}`));
  assert.match(calls.system, /"id":12,"name":"Minuman","type":2/);
  assert(!calls.system.includes("secret-session"));
});

test("invalid requests and missing rights never reach the model", async () => {
  const valid = { accountId: 1, text: "kopi 25 ribu" };
  const { send, calls } = fixture("{}");
  for (const body of [
    {}, { ...valid, text: "  " }, { ...valid, text: "a".repeat(2_001) },
    { ...valid, accountId: "1" }, { ...valid, system: "x" },
  ])
    assert.equal((await send(body)).status, 400);
  assert.equal((await send({ ...valid, accountId: 2 })).status, 403);
  assert.equal((await send(null, "GET")).status, 404);
  assert.deepEqual([calls.model, calls.counted], [0, 0]);
  for (const permissions of [{ "ai chatbot": 2, transaction: 1 }, { "ai chatbot": 1, transaction: 2 }]) {
    const denied = fixture("{}", permissions);
    assert.equal((await denied.send(valid)).status, 403);
    assert.equal(denied.calls.model, 0);
  }
});

test("an unreadable or empty answer is explained instead of guessed", async () => {
  for (const [answer, status, code] of [
    ["Maaf, saya tidak tahu.", 502, "QUICK_ENTRY_UNREADABLE"],
    [JSON.stringify({ items: [item({ amount: "banyak" })] }), 502, "QUICK_ENTRY_UNREADABLE"],
    [JSON.stringify({ items: [item({ amount: -5 })] }), 502, "QUICK_ENTRY_UNREADABLE"],
    [JSON.stringify({ items: Array(21).fill(item({})) }), 502, "QUICK_ENTRY_UNREADABLE"],
    ['{"items":[]}', 422, "QUICK_ENTRY_EMPTY"],
  ] as const) {
    const result = await fixture(answer).send({ accountId: 1, text: "halo" });
    assert.deepEqual([result.status, result.body.code], [status, code]);
  }
});

test("the runtime returns one complete answer and hides provider details", async (t) => {
  const storage = new LibSQLStore({ id: crypto.randomUUID(), url: ":memory:" });
  t.after(() => storage.close());
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const reply = (reason: string) =>
    new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: '{"items"' },
            { type: "text-delta", id: "1", delta: ":[]}" },
            { type: "text-end", id: "1" },
            { type: "finish", usage, finishReason: { unified: reason, raw: undefined } },
          ] as any,
        }),
      }),
    });
  const failing = new MockLanguageModelV4({
    doStream: async () => {
      throw Object.assign(new Error("provider-key-123"), { statusCode: 401 });
    },
  });
  const ask = async (model: any) => {
    const runtime = createRuntime(storage, { baseURL: "", apiKey: "", model: "mock" }, model);
    await runtime.ready;
    return runtime.ask("s", "t", AbortSignal.timeout(5_000));
  };
  assert.equal(await ask(reply("stop")), '{"items":[]}');
  for (const model of [reply("length"), failing])
    await assert.rejects(ask(model), (error: any) => {
      assert.equal(error.status, 502);
      assert.match(error.code, /^QUICK_ENTRY_/);
      assert(!error.message.includes("provider-key-123"));
      return true;
    });
});

test("transfers between accounts are neither income nor expense", async () => {
  const row = { idAkunKeuangan: 1, jenis: 2, name: "x", transactionDate: "2026-09-03T10:00:00" };
  const totals = await spendingSummary(
    {
      accounts: async () => [{ id: 1, name: "Utama" }],
      categories: async () => [],
      transactions: async () => [
        { ...row, id: 1, nominal: "100" },
        { ...row, id: 2, nominal: "900", transfer: true },
        { ...row, id: 3, jenis: 1, nominal: "700", transfer: true },
      ],
    },
    { accountId: 1, from: "2026-09-01", to: "2026-09-30" },
  );
  assert.deepEqual([totals.expense, totals.income, totals.transactionCount], ["100", "0", 1]);
});
