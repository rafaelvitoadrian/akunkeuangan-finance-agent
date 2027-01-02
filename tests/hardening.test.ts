import test from "node:test";
import assert from "node:assert/strict";
import { RequestContext } from "@mastra/core/request-context";
import { financeActionTools, parseChange } from "../src/finance-actions.js";
import { createAgentHandler } from "../src/handler.js";
import { localRateLimiter } from "../src/security.js";

const good = { accountId: 1, name: "Kopi", amount: 25000, type: 2, date: "2026-10-18T10:00" };
async function propose(input: unknown): Promise<any> {
  const requestContext = new RequestContext();
  requestContext.set("financeActions", async (change: unknown) => ({ change }));
  return (financeActionTools().prepare_finance_change as any).execute(input, { requestContext });
}

test("a transaction amount must be above zero, bounded and in whole cents", () => {
  for (const amount of [0, -1, 1e20, 10000000000000.01, 1.005])
    assert.throws(() => parseChange({ tool: "create_transaction", arguments: { ...good, amount } }), /amount/);
  for (const amount of [0.01, 150000.5, 1e13])
    assert.ok(parseChange({ tool: "create_transaction", arguments: { ...good, amount } }));
});

test("a proposal is accepted in the shapes models usually send", async () => {
  for (const input of [
    { tool: "create_transaction", arguments: { ...good, accountId: "1", amount: "25000", type: "2" } },
    { tool: "create_transaction", arguments: JSON.stringify(good) },
    { tool: "create_transaction", ...good },
    { tool: "create_transaction", arguments: good, reason: "dicatat" },
    { tool: "create_transaction", arguments: { ...good, date: "2026-10-18 10:00" } },
  ]) {
    const result = await propose(input);
    assert.deepEqual(result.change?.arguments, good, JSON.stringify(input));
  }
  const day = await propose({ tool: "create_transaction", arguments: { ...good, date: "2026-10-18" } });
  assert.equal(day.change.arguments.date, "2026-10-18T12:00");
});

test("an amount written with thousands separators is not guessed", async () => {
  await assert.rejects(
    propose({ tool: "create_transaction", arguments: { ...good, amount: "25.000" } }),
    /amount/,
  );
});

test("every answer carries transport security headers, and health says no more than up or down", async () => {
  const handler = createAgentHandler(
    { AGENT_ENABLED: "true", AGENT_ALLOWED_BACKENDS: "https://backend.invalid" },
    {
      runtime: async () => ({ ready: Promise.resolve(), probeModel: async () => {} }) as any,
      rateLimit: localRateLimiter(),
      health: async () => ({ ok: false, code: "PROVIDER_AUTH", checkedAt: 1 }),
    },
  );
  const health = await handler(new Request("https://app.invalid/__akun/agent/health"));
  assert.deepEqual([health.status, await health.json()], [503, { status: "DOWN" }]);
  const refused = await handler(new Request("https://app.invalid/__akun/agent/threads"));
  for (const response of [health, refused]) {
    assert.match(response.headers.get("strict-transport-security") || "", /max-age=\d{7,}/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
});
