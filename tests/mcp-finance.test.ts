import test from "node:test";
import assert from "node:assert/strict";
import { createMcpFinanceClient } from "../src/mcp-finance.js";
import { spendingSummary } from "../src/tools.js";

test("MCP refuses upstream redirects without sending its bearer to the redirect target", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const targets: string[] = [];
  globalThis.fetch = async (url, options) => {
    targets.push(String(url));
    assert.equal(options?.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "https://other.invalid" } });
  };
  const client = createMcpFinanceClient({ target: "https://fixture.invalid", token: "fixture-token", resource: "r", principal: "p" }, AbortSignal.timeout(5000));
  await assert.rejects(client.accounts(), { code: "MCP_BACKEND_REDIRECT" });
  assert.deepEqual(targets, ["https://fixture.invalid/api/v2/user/fetchAuthorizedPermissionProfiles"]);
});

const period = { from: "2026-09-01", to: "2026-09-30" };
const view = (...names: string[]) => [
  {
    userRoles: [
      {
        userRoleFunctions: names.map((functionName) => ({
          function: { functionName },
          accessLevel: { accessLevelName: "View" },
        })),
      },
    ],
  },
];

test("MCP finance reads use the current backend session, preserve exact values and never request a foreign account", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const seen: { path: string; host: string; token: string | null }[] = [];
  globalThis.fetch = async (url, options) => {
    const target = new URL(String(url));
    const token = new Headers(options?.headers).get("Authorization");
    const accountId = token === "Bearer fixture-a" ? 1 : 2;
    seen.push({
      path: target.pathname + target.search,
      host: target.hostname,
      token,
    });
    assert.equal(options?.method, "GET");
    assert.equal(options?.redirect, "manual");
    assert.equal(target.hostname, accountId === 1 ? "a.invalid" : "b.invalid");
    switch (target.pathname) {
      case "/api/v2/user/fetchAuthorizedPermissionProfiles":
        return Response.json({
          data: view("AkunKeuangan", "Category", "Transaction"),
        });
      case "/api/v1/akunkeuangan":
        return Response.json({
          data: [{ id: accountId, name: "Rekening uji" }],
        });
      case "/api/v1/category/lists":
        return Response.json([
          { categoryId: 4, categoryName: "Makan", categoryType: 2 },
        ]);
      case "/api/v1/transaksikeuangan/lists":
        assert.equal(target.searchParams.get("idAkun"), String(accountId));
        return Response.json({
          data: [
            {
              transactionId: 7,
              accountId,
              amount: "12.34",
              direction: "DEBIT",
              transactionAt: [2026, 9, 1, 2, 0],
            },
          ],
        });
      default:
        assert.fail(`unexpected fixture path ${target.pathname}`);
    }
  };
  const clients = ["a", "b"].map((id) =>
    createMcpFinanceClient(
      {
        target: `https://${id}.invalid`,
        token: `fixture-${id}`,
        principal: id,
        resource: id,
      },
      AbortSignal.timeout(5000),
    ),
  );
  const results = await Promise.all(
    clients.map((client, index) =>
      spendingSummary(client, { ...period, accountId: index + 1 }),
    ),
  );
  assert.deepEqual(
    results.map((result) => [result.expense, result.complete]),
    [
      ["12.34", true],
      ["12.34", true],
    ],
  );
  assert.equal(
    seen.filter(({ path }) =>
      path.includes("fetchAuthorizedPermissionProfiles"),
    ).length,
    2,
  );
  await clients[0].transactions(1);
  assert.equal(
    seen.filter(
      ({ host, path }) =>
        host === "a.invalid" && path.includes("transaksikeuangan/lists"),
    ).length,
    1,
  );
  await assert.rejects(clients[0].transactions(2));
  assert.equal(
    seen.filter(
      ({ host, path }) => host === "a.invalid" && path.includes("idAkun=2"),
    ).length,
    0,
  );
});

test("missing MCP read permission prevents transaction access and an incomplete payload fails the summary", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let allowTransactions = false;
  let calls = 0;
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("fetchAuthorizedPermissionProfiles"))
      return Response.json(
        view(
          "AkunKeuangan",
          "Category",
          ...(allowTransactions ? ["Transaction"] : []),
        ),
      );
    if (path.endsWith("akunkeuangan")) return Response.json([{ id: 1 }]);
    if (path.includes("category")) return Response.json([]);
    calls++;
    return Response.json({ data: [], totalElements: 4, last: false });
  };
  const connect = () =>
    createMcpFinanceClient(
      {
        target: "https://fixture.invalid",
        token: "fixture",
        principal: "fixture",
        resource: "fixture",
      },
      AbortSignal.timeout(5000),
    );
  await assert.rejects(
    spendingSummary(connect(), { ...period, accountId: 1 }),
    {
      code: "MCP_PERMISSION_DENIED",
    },
  );
  assert.equal(calls, 0);
  allowTransactions = true;
  await assert.rejects(
    spendingSummary(connect(), { ...period, accountId: 1 }),
    {
      code: "MCP_PARTIAL_DATA",
    },
  );
  assert.equal(calls, 1);
});

test("Rust 406 is a permission denial, not a backend outage", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ response: "Denied" }, { status: 406 });
  const client = createMcpFinanceClient({ target: "https://fixture.invalid", token: "fixture", resource: "r", principal: "p" }, AbortSignal.timeout(5000));
  await assert.rejects(client.accounts(), { status: 403, code: "MCP_PERMISSION_DENIED" });
});
