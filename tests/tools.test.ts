import { explicitAllAccountsRequest } from "../src/account-scope.js";
import test from "node:test";
import assert from "node:assert/strict";
import { RequestContext } from "@mastra/core/request-context";
import { noopObserve } from "@mastra/core/tools";
import {
  spendingSummary,
  listTransactions,
  financeTools,
} from "../src/tools.js";
import { money } from "../src/money.js";
import type { FinanceClient, Transaction } from "../src/financial-tracker.js";
const rows: Transaction[] = [
  {
    id: 1,
    idAkunKeuangan: 1,
    nominal: "0.1",
    jenis: 2,
    transactionDate: "2026-09-01T08:00:00",
    category: { id: 10 },
  },
  {
    id: 2,
    idAkunKeuangan: 1,
    nominal: "0.2",
    jenis: 2,
    transactionDate: "2026-09-30T08:00:00",
    category: { id: 10 },
  },
  {
    id: 3,
    idAkunKeuangan: 1,
    nominal: "1000.75",
    jenis: 1,
    transactionDate: "2026-09-02T08:00:00",
  },
  {
    id: 4,
    idAkunKeuangan: 1,
    nominal: "999",
    jenis: 2,
    transactionDate: "2026-10-01T08:00:00",
  },
];
const client: FinanceClient = {
  accounts: async () => [{ id: 1, name: "Utama" }],
  categories: async () => [
    { id: 10, category_name: "Makan", category_type: 2 },
  ],
  transactions: async () => rows,
};
const period = { from: "2026-09-01", to: "2026-09-30", accountId: 1 };
test("summary uses exact fractional arithmetic, inclusive calendar dates and actual categories", async () => {
  const result = await spendingSummary(client, period);
  assert.equal(result.expense, "0.3");
  assert.equal(result.income, "1000.75");
  assert.equal(result.net, "1000.45");
  assert.equal(result.transactionCount, 3);
  assert.deepEqual(result.topCategories, [
    { name: "Makan", total: "0.3", count: 2 },
  ]);
});
test("empty data is a complete zero, never an invented estimate", async () => {
  assert.equal(
    (await spendingSummary({ ...client, transactions: async () => [] }, period))
      .expense,
    "0",
  );
});
test("transaction timestamps use Jakarta dates across offsets, epoch values and local date arrays", async () => {
  const datedClient = {
    ...client,
    transactions: async () => [
      { ...rows[0], id: 1, transactionDate: "2026-08-31T17:30:00.012Z" },
      {
        ...rows[0],
        id: 2,
        transactionDate: Date.parse("2026-08-31T18:00:00Z"),
      },
      { ...rows[0], id: 3, transactionDate: [2026, 9, 1, 2, 0, 0] },
      { ...rows[0], id: 4, transactionDate: "2026-09-30T19:00:00+00:00" },
    ],
  };
  const summary = await spendingSummary(datedClient, period);
  assert.equal(summary.expense, "0.3");
  const list = await listTransactions(datedClient, period);
  assert.deepEqual(
    list.items.map((row) => row.date),
    ["2026-09-01T02:00:00", "2026-09-01T01:00:00", "2026-09-01T00:30:00"],
  );
});
test("unknown ownership is rejected before reading transactions", async () => {
  await assert.rejects(
    spendingSummary(client, { ...period, accountId: 99 }),
    /Rekening/,
  );
});
test("invalid/missing dates or data read errors abort rather than report partial totals", async () => {
  await assert.rejects(
    spendingSummary(
      {
        ...client,
        transactions: async () => [{ ...rows[0], transactionDate: "" }],
      },
      period,
    ),
    { code: "TRANSACTION_DATE_INVALID" },
  );
  await assert.rejects(
    spendingSummary(
      {
        ...client,
        categories: async () => {
          throw new Error("offline");
        },
      },
      period,
    ),
    /offline/,
  );
});
test("pagination is bounded, sorted and does not expose raw entity data", async () => {
  const result = await listTransactions(client, { ...period, limit: 1 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 2);
  assert.equal(result.nextOffset, 1);
  assert.equal(result.total, 3);
  assert.equal((await listTransactions(client, { ...period })).limit, 10);
  assert(!("idAkunKeuangan" in result.items[0]));
  assert(!("description" in result.items[0]));
  await assert.rejects(listTransactions(client, { ...period, limit: 26 }));
});
test("tool schemas reject calendar errors, reversed periods and unexpected execution options", async () => {
  for (const value of [
    { ...period, from: "2026-02-30" },
    { ...period, from: "2027-01-01" },
    { ...period, token: "secret" },
  ])
    await assert.rejects(spendingSummary(client, value));
  assert.deepEqual(Object.keys(financeTools()).sort(), [
    "compare_periods",
    "find_accounts",
    "get_balances",
    "get_spending_summary",
    "list_categories",
    "list_transactions",
  ]);
});

test("finance tools discover accounts before fetching only the selected scope", async () => {
  const requested: string[] = [];
  const requestContext = new RequestContext();
  requestContext.set("financeClient", {
    accounts: async () => {
      requested.push("accounts");
      return [
        { id: 1, name: "Utama", accountNumber: "1234567890" },
        { id: 2, name: "Cadangan", accountNumber: "0987654321" },
      ];
    },
    categories: async (id: number) => {
      requested.push(`categories:${id}`);
      return client.categories(id);
    },
    transactions: async (id: number) => {
      requested.push(`transactions:${id}`);
      return rows.map((row) => ({
        ...row,
        name: row.id === 1 ? "Makan pagi" : "Belanja",
      }));
    },
  });
  const tools = financeTools();
  const context = { requestContext, observe: noopObserve };
  const itemRequest = { ...period, offset: 0, limit: 10, query: "Makan" };
  await assert.rejects(tools.list_transactions.execute!(itemRequest, context), {
    code: "ACCOUNT_LOOKUP_REQUIRED",
  });
  assert.equal(requested.length, 0);
  assert.deepEqual(
    await tools.find_accounts.execute!({ query: "UTAMA", offset: 0 }, context),
    {
      total: 1,
      items: [{ id: 1, name: "Utama", accountNumberSuffix: "7890" }],
      nextOffset: null,
      accountsAvailable: 2,
    },
  );
  assert.deepEqual(requested, ["accounts"]);
  const categories = await tools.list_categories.execute!(
    { accountId: 1, query: "Makan", offset: 0 },
    context,
  );
  assert.deepEqual(categories, {
    total: 1,
    nextOffset: null,
    items: [{ id: 10, name: "Makan", direction: "expense" }],
  });
  const filtered = await tools.list_transactions.execute!(itemRequest, context);
  assert(filtered && "items" in filtered);
  assert.equal(filtered.total, 1);
  assert.deepEqual(
    filtered.items.map(({ name, amount }) => [name, amount]),
    [["Makan pagi", "0.1"]],
  );
  await assert.rejects(
    tools.list_transactions.execute!({ ...itemRequest, accountId: 2 }, context),
    { code: "ACCOUNT_LOOKUP_REQUIRED" },
  );
  assert.deepEqual(
    requested.filter((request) => request.startsWith("transactions")),
    ["transactions:1"],
  );
});

test("all-account summary only runs after lookup and an explicit aggregate request", async () => {
  assert(
    explicitAllAccountsRequest(
      "Berapa total pengeluaran di seluruh rekening saya?",
    ),
  );
  assert(
    explicitAllAccountsRequest("Summary of spending across all my accounts"),
  );
  assert(explicitAllAccountsRequest("Semua rekening aja"));
  assert(!explicitAllAccountsRequest("Lihat transaksi saya"));
  assert(!explicitAllAccountsRequest("Jangan hitung total semua rekening"));
  const requestContext = new RequestContext();
  let transactionReads = 0;
  requestContext.set("financeClient", {
    ...client,
    accounts: async () => [
      { id: 1, name: "Utama" },
      { id: 2, name: "Cadangan" },
    ],
    transactions: async (id: number) => {
      transactionReads++;
      return id === 1 ? rows : [];
    },
  });
  const tools = financeTools();
  const context = { requestContext, observe: noopObserve };
  const input = {
    from: period.from,
    to: period.to,
    allAccounts: true as const,
  };
  await assert.rejects(tools.get_spending_summary.execute!(input, context), {
    code: "ACCOUNT_SCOPE_REQUIRED",
  });
  await tools.find_accounts.execute!({ offset: 0 }, context);
  await assert.rejects(tools.get_spending_summary.execute!(input, context), {
    code: "ACCOUNT_SCOPE_REQUIRED",
  });
  assert.equal(transactionReads, 0);
  requestContext.set("allowAllAccounts", true);
  const summary = await tools.get_spending_summary.execute!(input, context);
  assert(summary && "scope" in summary);
  assert.equal(summary.scope.accountCount, 2);
  assert.equal(summary.expense, "0.3");
  assert.equal(transactionReads, 2);
});
test("money preserves decimal strings and refuses unsafe numeric precision or negative values", () => {
  assert.equal(money("9007199254740993.125").toFixed(), "9007199254740993.125");
  assert.equal(money(0.1).plus(money(0.2)).toFixed(), "0.3");
  for (const value of [
    -1,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "1e20",
    "0.1234567890123",
  ])
    assert.throws(() => money(value));
});
test("category classification matches existing report rules without using float sums", async () => {
  const result = await spendingSummary(
    {
      ...client,
      categories: async () => [
        { id: 10, category_name: "Gaji", category_type: 1 },
      ],
    },
    period,
  );
  assert.equal(result.expense, "0");
  assert.equal(result.income, "1001.05");
});
