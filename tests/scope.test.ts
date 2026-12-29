import test from "node:test";
import assert from "node:assert/strict";
import { RequestContext } from "@mastra/core/request-context";
import { noopObserve } from "@mastra/core/tools";
import { MessageList } from "@mastra/core/agent/message-list";
import { allAccountsRequested, matchAccounts } from "../src/account-scope.js";
import { accountBalances, comparePeriods, financeTools } from "../src/tools.js";
import type { FinanceClient } from "../src/financial-tracker.js";

const accounts = [
  { id: 1, name: "BCA Utama", accountNumber: "1234567890", saldo: 1500000.5 },
  { id: 2, name: "Dompet Harian", accountNumber: "555", saldo: "-250000.25" },
  { id: 3, name: "Tabungan", accountNumber: "777", saldo: 0 },
];
const client = (rows: any[] = accounts): FinanceClient => ({
  accounts: async () => rows,
  categories: async () => [
    { id: 10, category_name: "Makan", category_type: 2 },
    { id: 11, category_name: "Listrik", category_type: 2 },
  ],
  transactions: async (id) =>
    id === 1
      ? [
          [1, "100000", 2, "2026-08-10T10:00:00", 10],
          [2, "150000.5", 2, "2026-09-10T10:00:00", 10],
          [3, "20000", 2, "2026-09-11T10:00:00", 11],
          [4, "500000", 1, "2026-09-12T10:00:00", undefined],
        ].map(([rowId, nominal, jenis, transactionDate, category]) => ({
          id: rowId as number,
          idAkunKeuangan: 1,
          nominal: nominal as string,
          jenis: jenis as number,
          transactionDate,
          name: "x",
          ...(category ? { category: { id: category as number } } : {}),
        }))
      : [],
});
const context = (rows?: any[], allowAllAccounts = false) => {
  const requestContext = new RequestContext<any>();
  requestContext.set("financeClient", client(rows));
  requestContext.set("allowAllAccounts", allowAllAccounts);
  return { requestContext, observe: noopObserve } as any;
};
const history = (...turns: [string, string][]) => {
  const list = new MessageList({ threadId: "t", resourceId: "r" });
  for (const [role, text] of turns)
    list.add(
      { id: crypto.randomUUID(), role, parts: [{ type: "text", text }] } as any,
      role === "user" ? "input" : "response",
    );
  return list.get.all.db();
};

test("generic wording lists every account instead of reporting none", async () => {
  for (const query of ["", " ", "*", "semua", "rekening", "kantong", "Semua rekening saya", "daftar kantong"])
    assert.equal(matchAccounts(accounts, query).length, 3, query);
  const names = (query: string) =>
    matchAccounts(accounts, query).map(({ name }) => name);
  assert.deepEqual(names("rekening bca"), ["BCA Utama"]);
  assert.deepEqual(names("7890"), ["BCA Utama"]);
  assert.equal(names("dompet")[0], "Dompet Harian");
  assert.equal(names("tabungan")[0], "Tabungan");
  assert.deepEqual(names("Mandiri"), []);
  const tools = financeTools();
  const missing: any = await tools.find_accounts.execute!(
    { query: "Mandiri", offset: 0 },
    context(),
  );
  assert.deepEqual([missing.total, missing.accountsAvailable], [0, 3]);
  const all: any = await tools.find_accounts.execute!(
    { query: "", offset: 0 },
    context(),
  );
  assert.deepEqual(
    all.items.map(({ balance }: any) => balance),
    ["1500000.5", "-250000.25", "0"],
  );
});

test("all accounts are understood in everyday words and in short follow-ups", () => {
  for (const text of [
    "Total pengeluaran semua kantong",
    "semua dompet bulan ini",
    "seluruh kantongku dong",
    "Semua rekening, jangan tanya lagi",
  ])
    assert(allAccountsRequested(text), text);
  const question = history(
    ["user", "berapa pengeluaran bulan ini?"],
    ["assistant", "Untuk kantong yang mana, BCA atau semuanya?"],
  );
  for (const text of ["semua", "semuanya", "ya, semua", "Iya semua aja.", "semuanya dong"])
    assert(allAccountsRequested(text, question), text);
  // A short answer means accounts only after a question about accounts.
  assert(!allAccountsRequested("semua"));
  assert(
    !allAccountsRequested("semua", history(["user", "a"], ["assistant", "Kategori apa?"])),
  );
  const earlier = history(
    ["user", "pengeluaran semua kantong bulan ini"],
    ["assistant", "Rp10"],
  );
  assert(allAccountsRequested("kalau bulan lalu?", earlier));
  assert(!allAccountsRequested("jangan semua kantong, BCA saja", earlier));
  assert(!allAccountsRequested("lihat semua transaksi BCA"));
});

test("balances are exact, include negatives and are refused when one is unreadable", async () => {
  const result = await accountBalances(client());
  assert.equal(result.total, "1250000.25");
  assert.deepEqual(
    result.items.map(({ name }) => name),
    ["BCA Utama", "Tabungan", "Dompet Harian"],
  );
  await assert.rejects(accountBalances(client([{ id: 9, name: "Rusak" }])), {
    code: "BALANCE_UNAVAILABLE",
  });
  assert.equal((await accountBalances(client([]))).total, "0");
});

test("a named account needs no separate lookup and an unclear one lists the choices", async () => {
  const { get_spending_summary: summary, list_transactions: list } =
    financeTools();
  const september = { from: "2026-09-01", to: "2026-09-30" };
  const named: any = await summary.execute!(
    { ...september, accountName: "bca" },
    context(),
  );
  assert.equal(named.expense, "170000.5");
  assert.equal(named.scope.accountName, "BCA Utama");
  await assert.rejects(summary.execute!(september, context()) as any, {
    code: "ACCOUNT_SCOPE_REQUIRED",
    message: /BCA Utama, Dompet Harian, Tabungan/,
  });
  await assert.rejects(
    summary.execute!({ ...september, accountName: "Mandiri" }, context()) as any,
    { code: "ACCOUNT_NOT_FOUND", message: /BCA Utama/ },
  );
  // Asking for everything without the user's wording is still refused.
  await assert.rejects(
    summary.execute!({ ...september, allAccounts: true }, context()) as any,
    { code: "ACCOUNT_SCOPE_REQUIRED" },
  );
  const all: any = await summary.execute!(
    { ...september, allAccounts: true },
    context(undefined, true),
  );
  assert.equal(all.scope.accountCount, 3);
  // With a single account there is nothing to ask.
  const only: any = await list.execute!(
    { ...september, offset: 0, limit: 10 },
    context(accounts.slice(0, 1)),
  );
  assert.equal(only.total, 3);
});

test("two periods are compared with exact differences and percentages", async () => {
  const result = await comparePeriods(client(), {
    accountId: 1,
    from: "2026-09-01",
    to: "2026-09-30",
    previousFrom: "2026-08-01",
    previousTo: "2026-08-31",
  });
  assert.deepEqual(result.expense, {
    current: "170000.5",
    previous: "100000",
    difference: "70000.5",
    percent: "70.0",
  });
  assert.equal(result.income.percent, null);
  assert.deepEqual(result.net, {
    current: "329999.5",
    previous: "-100000",
    difference: "429999.5",
    percent: "430.0",
  });
  assert.deepEqual(result.expenseCategories[0], {
    name: "Makan",
    current: "150000.5",
    previous: "100000",
    difference: "50000.5",
  });
});

test("totals cover more than twenty accounts when the server has reports", async () => {
  const many = Array.from({ length: 35 }, (_, index) => ({
    id: index + 1,
    name: `K${index + 1}`,
  }));
  let running = 0,
    peak = 0;
  const reporting: FinanceClient = {
    ...client(many),
    transactionReport: async () => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return [{ categoryId: null, categoryName: "A", type: 2, total: 10.5, count: 1 }];
    },
  };
  const { spendingSummary } = await import("../src/tools.js");
  const input = { from: "2026-09-01", to: "2026-09-30", allAccounts: true } as const;
  const result = await spendingSummary(reporting, input);
  assert.deepEqual([result.expense, result.transactionCount], ["367.5", 35]);
  assert(peak > 1 && peak <= 5);
  await assert.rejects(
    spendingSummary({ ...reporting, accountLimit: 30 }, input),
    { code: "DATA_LIMIT" },
  );
});
