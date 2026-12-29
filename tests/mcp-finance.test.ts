import test from "node:test";
import assert from "node:assert/strict";
import { createMcpFinanceClient } from "../src/mcp-finance.js";
import { listTransactions, spendingSummary } from "../src/tools.js";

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
      // A server from before the report endpoint.
      case "/api/v1/transaksikeuangan/report":
        return new Response(null, { status: 404 });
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
  await clients[0].transactions(1, period);
  assert.equal(await clients[0].transactionReport!(1, period), null);
  assert.equal(
    seen.filter(({ host, path }) => host === "a.invalid" && path.includes("/report"))
      .length,
    1,
  );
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
    if (path.endsWith("/report")) {
      assert(allowTransactions);
      return new Response(null, { status: 404 });
    }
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

// Behaves like the Rust backend: reports, filters and pages; never more than a page.
const pagingServer = (
  t: { after(fn: () => void): void },
  change: { report?: object; list?: object; views?: string[] } = {},
) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const total = 12_345;
  const seen: URL[] = [];
  globalThis.fetch = async (url) => {
    const target = new URL(String(url));
    const query = target.searchParams;
    seen.push(target);
    switch (target.pathname) {
      case "/api/v2/user/fetchAuthorizedPermissionProfiles":
        return Response.json(view(...(change.views ?? ["AkunKeuangan", "Category", "Transaction"])));
      case "/api/v1/akunkeuangan":
        return Response.json([{ id: 1, name: "Utama" }]);
      case "/api/v1/category/lists":
        return Response.json([
          { id: 4, categoryName: "Makan", categoryType: 2 },
          { id: 5, categoryName: "Gaji", categoryType: 1 },
        ]);
      case "/api/v1/transaksikeuangan/report":
        return Response.json({
          IdAkun: 1,
          data: {
            date_from: query.get("date_from"),
            date_to: query.get("date_to"),
            count: total,
            invalid: 0,
            categories: [
              { category_id: 5, category_name: "Gaji", category_type: 1, amount: 9000000.5, count: 45 },
              { category_id: 4, category_name: "Makan", category_type: 2, amount: 120000.1, count: 12_000 },
              { category_id: null, category_name: null, category_type: 2, amount: 0.2, count: 300 },
            ],
            ...change.report,
          },
        });
      case "/api/v1/transaksikeuangan/lists": {
        const [page, limit] = [Number(query.get("page")), Number(query.get("limit"))];
        assert(page > 0 && limit > 0 && limit <= 200, "the list must be paged");
        const first = (page - 1) * limit;
        return Response.json({
          data: Array.from({ length: Math.max(0, Math.min(limit, total - first)) }, (_, index) => ({
            id: total - first - index,
            idAkunKeuangan: 1,
            nominal: 10,
            jenis: 1,
            transactionDate: "2026-09-15T08:00:00",
            category: { id: 4 },
          })),
          pagination: { page, limit, total, total_pages: Math.ceil(total / limit) },
          ...change.list,
        });
      }
      default:
        assert.fail(`unexpected fixture path ${target.pathname}`);
    }
  };
  return {
    seen,
    client: createMcpFinanceClient(
      { target: "https://fixture.invalid", token: "fixture", principal: "p", resource: "r" },
      AbortSignal.timeout(5000),
    ),
  };
};

test("a summary beyond the row limit comes from the server report without reading transactions", async (t) => {
  const { client, seen } = pagingServer(t);
  const summary = await spendingSummary(client, { ...period, accountId: 1 });
  assert.deepEqual(
    [summary.transactionCount, summary.income, summary.expense, summary.net],
    [12_345, "9000000.5", "120000.3", "8880000.2"],
  );
  assert.deepEqual(summary.topCategories, [
    { name: "Makan", total: "120000.1", count: 12_000 },
    { name: "Tanpa kategori", total: "0.2", count: 300 },
  ]);
  const food = await spendingSummary(client, { ...period, accountId: 1, categoryId: 4 });
  assert.deepEqual([food.transactionCount, food.expense, food.income], [12_000, "120000.1", "0"]);
  const income = await spendingSummary(client, { ...period, accountId: 1, direction: "income" });
  assert.deepEqual([income.transactionCount, income.expense, income.income], [45, "0", "9000000.5"]);
  await assert.rejects(
    spendingSummary(client, { ...period, accountId: 1, categoryId: 99 }),
    { code: "CATEGORY_NOT_FOUND" },
  );
  assert(!seen.some(({ pathname }) => pathname.endsWith("transaksikeuangan/lists")));
});

test("a transaction list reads one server page for any offset", async (t) => {
  const { client, seen } = pagingServer(t);
  for (const [offset, limit] of [[0, 10], [25, 25], [7, 10], [199, 25], [9_999, 25]]) {
    const before = seen.length;
    const list = await listTransactions(client, { ...period, accountId: 1, offset, limit });
    assert.equal(list.total, 12_345);
    assert.equal(list.nextOffset, offset + limit);
    assert.deepEqual(
      list.items.map(({ id }) => id),
      Array.from({ length: limit }, (_, index) => 12_345 - offset - index),
      `${offset}/${limit}`,
    );
    // The category decides the direction, as in the application's report.
    assert.equal(list.items[0].direction, "expense");
    const reads = seen.slice(before).filter(({ pathname }) => pathname.endsWith("/lists") && pathname.includes("transaksi"));
    assert.equal(reads.length, 1);
    assert.equal(reads[0].searchParams.get("date_from"), period.from);
    assert.equal(reads[0].searchParams.get("date_to"), period.to);
  }
});

test("inconsistent server totals and pages are refused instead of shown as complete", async (t) => {
  const summary = (report: object) =>
    spendingSummary(pagingServer(t, { report }).client, { ...period, accountId: 1 });
  await assert.rejects(summary({ invalid: 1 }), { code: "TRANSACTION_INVALID" });
  await assert.rejects(summary({ count: 12_346 }), { code: "MCP_INVALID_DATA" });
  await assert.rejects(summary({ date_from: "2026-01-01" }), { code: "MCP_INVALID_DATA" });
  await assert.rejects(
    listTransactions(
      pagingServer(t, { list: { data: [] } }).client,
      { ...period, accountId: 1 },
    ),
    { code: "MCP_INVALID_DATA" },
  );
  const { client, seen } = pagingServer(t, { views: ["AkunKeuangan", "Transaction"] });
  await assert.rejects(spendingSummary(client, { ...period, accountId: 1 }), { code: "MCP_PERMISSION_DENIED" });
  assert(!seen.some(({ pathname }) => pathname.endsWith("/report")));
});

test("a name search is narrowed by the server and then matched exactly", async (t) => {
  const row = { idAkunKeuangan: 1, nominal: 5, jenis: 2, transactionDate: "2026-09-15T08:00:00" };
  const { client, seen } = pagingServer(t);
  const paged = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const target = new URL(String(url));
    if (!target.pathname.endsWith("transaksikeuangan/lists")) return paged(url, options);
    seen.push(target);
    return Response.json([
      { ...row, id: 1, name: "Kopi  Susu" },
      { ...row, id: 2, name: "Belanja", description: "kopi susu" },
    ]);
  };
  const search = async (query: string) => {
    const list = await listTransactions(client, { ...period, accountId: 1, query });
    const read = seen.findLast(({ pathname }) => pathname.endsWith("transaksikeuangan/lists"));
    return [read!.searchParams.get("search"), list.items.map(({ id }) => id)];
  };
  assert.deepEqual(await search("  KOPI susu "), ["kopi", [1]]);
  // Case rules for other letters depend on the database, so nothing is narrowed.
  assert.deepEqual(await search("é"), [null, []]);
  const summary = await spendingSummary(client, { ...period, accountId: 1, query: "kopi" });
  assert.deepEqual([summary.expense, summary.transactionCount], ["5", 1]);
});
