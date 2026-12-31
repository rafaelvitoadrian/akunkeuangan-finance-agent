import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { decimalText, money, signedMoney, zero } from "./money.js";
import type { FinanceClient, Transaction } from "./financial-tracker.js";
import { AgentError } from "./errors.js";
import { MAX_PAGE_ROWS } from "./mcp-finance.js";
import { matchAccounts, searchKey } from "./account-scope.js";

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "Tanggal tidak valid");
const range = {
  from: date,
  to: date,
};
const accountId = z.number().int().positive();
const searchText = z.string().trim().min(1).max(120).optional();
const filters = {
  query: searchText,
  categoryId: z.number().int().positive().optional(),
  direction: z.enum(["income", "expense"]).optional(),
};
const validRange = (value: { from: string; to: string }) =>
  value.from <= value.to;
const summaryInput = z
  .object({
    ...range,
    ...filters,
    accountId: accountId.optional(),
    allAccounts: z.literal(true).optional(),
  })
  .strict()
  .refine(validRange, "Tanggal awal harus sebelum akhir")
  .refine(
    ({ accountId, allAccounts }) =>
      (accountId !== undefined) !== (allAccounts === true),
    "Pilih tepat satu rekening atau cakupan semua rekening.",
  )
  .refine(
    ({ allAccounts, categoryId }) => !allAccounts || categoryId === undefined,
    "ID kategori hanya berlaku pada satu rekening.",
  );
const listInput = z
  .object({
    ...range,
    ...filters,
    accountId,
    offset: z.number().int().min(0).max(10_000).default(0),
    limit: z.number().int().min(1).max(25).default(10),
  })
  .strict()
  .refine(validRange);
const categoryOutput = z.object({
  name: z.string(),
  total: z.string(),
  count: z.number().int(),
});
const period = { from: z.string(), to: z.string(), currency: z.literal("IDR") };
const lookup = {
  query: z.string().trim().max(120).optional(),
  offset: z.number().int().min(0).max(1_000).default(0),
};
const LOOKUP_PAGE = 10;
const BALANCE_ROWS = 50;
const DEFAULT_ACCOUNT_LIMIT = 40;
const REPORTS_AT_ONCE = 5;
const scopedAccount = z.object({
  id: z.number().int().positive(),
  name: z.string(),
});
const transactionScope = z.object({
  accountId: accountId.nullable(),
  accountName: z.string().nullable(),
  accountCount: z.number().int().nonnegative(),
});

type Discovery = { accountIds: Set<number> };

function lookupPage<T>(items: T[], offset: number) {
  return {
    total: items.length,
    nextOffset:
      offset + LOOKUP_PAGE < items.length ? offset + LOOKUP_PAGE : null,
    items: items.slice(offset, offset + LOOKUP_PAGE),
  };
}

function transactionDate(value: unknown, localTime: Intl.DateTimeFormat) {
  const pad = (n: number) => String(n).padStart(2, "0");
  if (
    Array.isArray(value) &&
    value.length >= 3 &&
    value.length <= 7 &&
    value.every(Number.isInteger)
  ) {
    const [year, month, day, hour = 0, minute = 0, second = 0, nanos = 0] =
      value;
    if (nanos < 0 || nanos > 999_999_999) return null;
    value = `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
  }
  let instant: Date;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    instant = new Date(Math.abs(value) < 1e11 ? value * 1000 : value);
  } else if (typeof value === "string") {
    const match =
      /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(
        value.trim(),
      );
    if (!match || !date.safeParse(match[1]).success) return null;
    const [
      ,
      day,
      hour = "00",
      minute = "00",
      second = "00",
      fraction = "",
      zone,
    ] = match;
    if (+hour > 23 || +minute > 59 || +second > 59) return null;
    const wallTime = `${day}T${hour}:${minute}:${second}`;
    if (!zone) return wallTime;
    instant = new Date(`${wallTime}${fraction.slice(0, 4)}${zone}`);
  } else {
    return null;
  }
  if (!Number.isFinite(instant.getTime())) return null;
  const parts = Object.fromEntries(
    localTime.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return date.safeParse(day).success
    ? `${day}T${parts.hour}:${parts.minute}:${parts.second}`
    : null;
}

type Filters = z.infer<typeof summaryInput>;

function assertAccountLimit(accounts: unknown[], limit: number) {
  if (accounts.length > limit)
    throw new AgentError(
      422,
      "DATA_LIMIT",
      `Pilih satu rekening. Batas analisis ini adalah ${limit} rekening sekaligus.`,
    );
}

/** Keeps the order of `items` while a few reads run side by side. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  read: (item: T) => Promise<R>,
) {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += limit)
    results.push(
      ...(await Promise.all(items.slice(start, start + limit).map(read))),
    );
  return results;
}

async function accountScope(client: FinanceClient, input: Filters) {
  const owned = await client.accounts();
  const accounts =
    input.allAccounts === true
      ? owned
      : owned.filter((row) => Number(row.id) === input.accountId);
  if (input.accountId && !accounts.length)
    throw new AgentError(
      403,
      "ACCOUNT_FORBIDDEN",
      "Rekening bukan milik sesi ini.",
    );
  assertAccountLimit(accounts, client.accountLimit ?? DEFAULT_ACCOUNT_LIMIT);
  const scope = {
    accountId: input.accountId ?? null,
    accountName: input.accountId
      ? String(accounts[0]?.name || "Rekening").slice(0, 120)
      : null,
    accountCount: accounts.length,
  };
  return { accounts, scope };
}

async function accountCategories(
  client: FinanceClient,
  accountId: number,
  categoryId?: number,
) {
  const rows = await client.categories(accountId);
  const map = new Map(rows.map((row) => [Number(row.id), row]));
  if (categoryId && !map.has(categoryId))
    throw new AgentError(
      404,
      "CATEGORY_NOT_FOUND",
      "Kategori tidak ditemukan pada rekening tersebut.",
    );
  return map;
}

/** Adds the calendar date, direction and names shown to the user. */
function transactionReader(timezone: string) {
  const localTime = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return (row: Transaction, account: any, categories: Map<number, any>) => {
    const date = transactionDate(row.transactionDate, localTime);
    if (!date)
      throw new AgentError(
        502,
        "TRANSACTION_DATE_INVALID",
        "Ada transaksi dengan tanggal yang tidak dapat dibaca. Periksa data transaksi sebelum meminta total lengkap.",
      );
    const category = categories.get(Number(row.category?.id));
    // Match the application's report classification, without its float sums.
    const categoryType = Number(category?.category_type);
    const type = [1, 2].includes(categoryType)
      ? categoryType
      : Number(row.jenis);
    if (![1, 2].includes(type))
      throw new Error("Arah transaksi tidak diketahui.");
    return {
      row,
      date,
      type,
      account: String(account.name || "Rekening").slice(0, 120),
      category: String(category?.category_name || "Tanpa kategori").slice(
        0,
        120,
      ),
    };
  };
}

function periodFilter({ from, to, categoryId, query }: Filters) {
  // The server matches the text as written, in more fields than the name. One
  // plain word finds every name the exact check in readRows can accept, even
  // when spacing or accents differ.
  const [search] = searchKey(query)
    .split(" ")
    .filter((word) => /^[!-~]+$/.test(word))
    .sort((a, b) => b.length - a.length);
  return {
    from,
    to,
    ...(categoryId && { categoryId }),
    ...(search && { search }),
  };
}

function matchesDirection(type: number, direction: Filters["direction"]) {
  return !direction || (type === 1 ? "income" : "expense") === direction;
}

/** Reads the transactions themselves. Servers may ignore the period, so every
 * filter is applied here as well. `complete` holds rows that were already read. */
async function readRows(
  client: FinanceClient,
  input: Filters,
  timezone: string,
  complete?: Transaction[],
) {
  const { accounts, scope } = await accountScope(client, input);
  // Reading rows takes two requests per account, a report only one.
  assertAccountLimit(
    accounts,
    Math.ceil((client.accountLimit ?? DEFAULT_ACCOUNT_LIMIT) / 2),
  );
  const query = searchKey(input.query);
  const describe = transactionReader(timezone);
  const result: ReturnType<typeof describe>[] = [];
  for (const account of accounts) {
    const id = Number(account.id);
    const [rows, categories] = await Promise.all([
      complete ?? client.transactions(id, periodFilter(input)),
      accountCategories(client, id, input.categoryId),
    ]);
    for (const row of rows) {
      if (input.categoryId && Number(row.category?.id) !== input.categoryId)
        continue;
      if (query && !searchKey(row.name).includes(query)) continue;
      const entry = describe(row, account, categories);
      const day = entry.date.slice(0, 10);
      if (day < input.from || day > input.to) continue;
      if (!matchesDirection(entry.type, input.direction)) continue;
      result.push(entry);
      if (result.length > 20_000)
        throw new Error("Data melewati batas analisis. Pilih satu rekening.");
    }
  }
  return { rows: result, scope };
}

/** Totals computed by the server, whatever the number of transactions. Null when
 * a name filter is used or the server has no report. */
async function reportTotals(client: FinanceClient, input: Filters) {
  const read = client.transactionReport;
  if (searchKey(input.query) || !read) return null;
  const { accounts, scope } = await accountScope(client, input);
  if (input.categoryId && input.accountId)
    await accountCategories(client, input.accountId, input.categoryId);
  const period = { from: input.from, to: input.to };
  // The first answer shows whether the server has reports at all.
  const [first, ...others] = accounts.map((account) => Number(account.id));
  const reports = first === undefined ? [] : [await read(first, period)];
  if (reports[0])
    reports.push(
      ...(await mapLimited(others, REPORTS_AT_ONCE, (id) => read(id, period))),
    );
  const entries = [];
  for (const report of reports) {
    if (!report) return null;
    for (const entry of report) {
      if (input.categoryId && entry.categoryId !== input.categoryId) continue;
      if (!matchesDirection(entry.type, input.direction)) continue;
      entries.push({
        type: entry.type,
        category: entry.categoryName,
        amount: money(entry.total),
        count: entry.count,
      });
    }
  }
  return { entries, scope };
}

async function rowTotals(
  client: FinanceClient,
  input: Filters,
  timezone: string,
) {
  const { rows, scope } = await readRows(client, input, timezone);
  return {
    entries: rows
      // The server's reports leave transfers out as well.
      .filter(({ row }) => !row.transfer)
      .map(({ row, type, category }) => ({
        type,
        category,
        amount: money(row.nominal),
        count: 1,
      })),
    scope,
  };
}

async function periodTotals(
  client: FinanceClient,
  input: Filters,
  timezone: string,
) {
  const { entries, scope } =
    (await reportTotals(client, input)) ??
    (await rowTotals(client, input, timezone));
  let expense = zero(),
    income = zero(),
    transactionCount = 0;
  const categories = new Map<
    string,
    { total: ReturnType<typeof zero>; count: number }
  >();
  for (const { type, category, amount, count } of entries) {
    transactionCount += count;
    if (type === 1) income = income.plus(amount);
    else {
      expense = expense.plus(amount);
      const current = categories.get(category) || { total: zero(), count: 0 };
      current.total = current.total.plus(amount);
      current.count += count;
      categories.set(category, current);
    }
  }
  return {
    scope,
    transactionCount,
    income,
    expense,
    net: income.minus(expense),
    categories,
  };
}

export async function spendingSummary(
  client: FinanceClient,
  input: z.infer<typeof summaryInput>,
  timezone = "Asia/Jakarta",
) {
  const parsed = summaryInput.parse(input);
  const totals = await periodTotals(client, parsed, timezone);
  return {
    from: parsed.from,
    to: parsed.to,
    currency: "IDR" as const,
    scope: totals.scope,
    transactionCount: totals.transactionCount,
    income: decimalText(totals.income),
    expense: decimalText(totals.expense),
    net: decimalText(totals.net),
    topCategories: [...totals.categories]
      .sort((a, b) => b[1].total.comparedTo(a[1].total))
      .slice(0, 10)
      .map(([name, entry]) => ({
        name,
        total: decimalText(entry.total),
        count: entry.count,
      })),
    complete: true as const,
  };
}

/** Exact differences between two periods, so the model never subtracts. */
export async function comparePeriods(
  client: FinanceClient,
  input: Filters & { previousFrom: string; previousTo: string },
  timezone = "Asia/Jakarta",
) {
  const { previousFrom, previousTo, ...rest } = input;
  const current = summaryInput.parse(rest);
  const previous = summaryInput.parse({
    ...rest,
    from: previousFrom,
    to: previousTo,
  });
  const now = await periodTotals(client, current, timezone);
  const before = await periodTotals(client, previous, timezone);
  const change = (key: "income" | "expense" | "net") => {
    const difference = now[key].minus(before[key]);
    return {
      current: decimalText(now[key]),
      previous: decimalText(before[key]),
      difference: decimalText(difference),
      // No percentage exists relative to zero.
      percent: before[key].isZero()
        ? null
        : difference.div(before[key].abs()).times(100).toFixed(1),
    };
  };
  const names = new Set([...now.categories.keys(), ...before.categories.keys()]);
  return {
    currency: "IDR" as const,
    scope: now.scope,
    current: {
      from: current.from,
      to: current.to,
      transactionCount: now.transactionCount,
    },
    previous: {
      from: previous.from,
      to: previous.to,
      transactionCount: before.transactionCount,
    },
    income: change("income"),
    expense: change("expense"),
    net: change("net"),
    expenseCategories: [...names]
      .map((name) => {
        const latest = now.categories.get(name)?.total ?? zero();
        const earlier = before.categories.get(name)?.total ?? zero();
        return { name, latest, earlier, difference: latest.minus(earlier) };
      })
      .sort((a, b) => b.difference.abs().comparedTo(a.difference.abs()))
      .slice(0, 10)
      .map(({ name, latest, earlier, difference }) => ({
        name,
        current: decimalText(latest),
        previous: decimalText(earlier),
        difference: decimalText(difference),
      })),
    complete: true as const,
  };
}

function accountBalance(account: { saldo?: unknown }) {
  try {
    return typeof account.saldo === "string" ||
      typeof account.saldo === "number"
      ? signedMoney(account.saldo)
      : null;
  } catch {
    return null;
  }
}

export async function accountBalances(client: FinanceClient) {
  const accounts = (await client.accounts()).map((account) => ({
    id: Number(account.id),
    name: String(account.name || "Rekening").slice(0, 120),
    balance: accountBalance(account),
  }));
  let total = zero();
  for (const { name, balance } of accounts) {
    if (!balance)
      throw new AgentError(
        502,
        "BALANCE_UNAVAILABLE",
        `Saldo rekening ${name} tidak dapat dibaca, jadi total saldo belum dapat dipastikan.`,
      );
    total = total.plus(balance);
  }
  return {
    currency: "IDR" as const,
    total: decimalText(total),
    accountCount: accounts.length,
    items: accounts
      .sort((a, b) => b.balance!.comparedTo(a.balance!))
      .slice(0, BALANCE_ROWS)
      .map(({ balance, ...account }) => ({
        ...account,
        balance: decimalText(balance!),
      })),
  };
}

/** The smallest server page that contains the whole requested window. */
function pageAround(offset: number, limit: number) {
  for (let size = limit; size <= MAX_PAGE_ROWS; size++) {
    const skip = offset % size;
    if (skip + limit <= size)
      return { page: (offset - skip) / size + 1, size, skip };
  }
  return null;
}

/** Lets the server sort and page. The name filter and the direction (which
 * follows the category) have no exact server equivalent, so those read rows. */
async function serverPage(
  client: FinanceClient,
  input: z.infer<typeof listInput>,
  timezone: string,
) {
  const window = pageAround(input.offset, input.limit);
  if (
    !window ||
    searchKey(input.query) ||
    input.direction ||
    !client.transactionPage
  )
    return {};
  const { accounts, scope } = await accountScope(client, input);
  const [data, categories] = await Promise.all([
    client.transactionPage(
      input.accountId,
      periodFilter(input),
      window.page,
      window.size,
    ),
    accountCategories(client, input.accountId, input.categoryId),
  ]);
  if (data.total === null) return { complete: data.rows };
  const describe = transactionReader(timezone);
  return {
    result: {
      scope,
      total: data.total,
      items: data.rows
        .slice(window.skip, window.skip + input.limit)
        .map((row) => describe(row, accounts[0], categories)),
    },
  };
}

export async function listTransactions(
  client: FinanceClient,
  input: z.input<typeof listInput>,
  timezone = "Asia/Jakarta",
) {
  const parsed = listInput.parse(input);
  const { offset, limit } = parsed;
  const page = await serverPage(client, parsed, timezone);
  let { total, items, scope } = page.result ?? {
    total: 0,
    items: [],
    scope: undefined,
  };
  if (!scope) {
    const read = await readRows(client, parsed, timezone, page.complete);
    read.rows.sort(
      (a, b) =>
        b.date.localeCompare(a.date) || Number(b.row.id) - Number(a.row.id),
    );
    scope = read.scope;
    total = read.rows.length;
    items = read.rows.slice(offset, offset + limit);
  }
  return {
    from: parsed.from,
    to: parsed.to,
    currency: "IDR" as const,
    scope,
    total,
    offset,
    limit,
    nextOffset: offset + limit < total ? offset + limit : null,
    items: items.map(({ row, date, account, category, type }) => ({
      id: Number(row.id),
      account,
      category,
      name: String(row.name || "").slice(0, 200),
      date,
      amount: decimalText(money(row.nominal)),
      direction: type === 1 ? ("income" as const) : ("expense" as const),
    })),
  };
}

const accountName = z
  .string()
  .trim()
  .max(120)
  .optional()
  .describe("Nama atau nomor rekening seperti disebut pengguna");
const scopeInput = {
  accountId: accountId.optional().describe("ID dari hasil tool pada giliran ini"),
  accountName,
  allAccounts: z
    .boolean()
    .optional()
    .describe("true hanya bila pengguna meminta semua rekening"),
};
type ScopeInput = {
  accountId?: number;
  accountName?: string;
  allAccounts?: boolean;
};
const lookupOutput = {
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
};
const changeOutput = z.object({
  current: z.string(),
  previous: z.string(),
  difference: z.string(),
  percent: z.string().nullable(),
});
const comparedPeriod = z.object({
  from: z.string(),
  to: z.string(),
  transactionCount: z.number().int(),
});

export function financeTools() {
  const client = (context: any): FinanceClient => {
    const value = context?.requestContext?.get("financeClient");
    if (!value) throw new Error("Sesi tool tidak tersedia.");
    return value;
  };
  const timezone = (context: any) =>
    context?.requestContext?.get("timezone") || "Asia/Jakarta";
  const discovery = (context: any): Discovery => {
    const request = context?.requestContext;
    if (!request) throw new Error("Konteks pencarian rekening tidak tersedia.");
    let state = request.get("financeDiscovery") as Discovery | undefined;
    if (!state) {
      state = { accountIds: new Set() };
      request.set("financeDiscovery", state);
    }
    return state;
  };
  // An ID must come from this turn's results: the model may remember a wrong one.
  const findAccount = async (
    { accountId, accountName }: ScopeInput,
    context: any,
  ) => {
    const { accountIds } = discovery(context);
    if (accountId !== undefined && (accountIds.has(accountId) || !accountName)) {
      if (accountIds.has(accountId)) return accountId;
      throw new AgentError(
        400,
        "ACCOUNT_LOOKUP_REQUIRED",
        "ID rekening belum dikenal pada giliran ini. Isi accountName atau panggil find_accounts terlebih dahulu.",
      );
    }
    const accounts = await client(context).accounts();
    const matches = matchAccounts(accounts, accountName);
    const same = matches.filter(
      ({ name }) => accountName && searchKey(name) === searchKey(accountName),
    );
    const found = same.length === 1 ? same : matches;
    if (found.length !== 1) {
      const names = (found.length ? found : accounts)
        .slice(0, LOOKUP_PAGE)
        .map(({ name }) => String(name || "Rekening").slice(0, 60))
        .join(", ");
      throw found.length
        ? new AgentError(
            400,
            "ACCOUNT_SCOPE_REQUIRED",
            `Rekening belum jelas. Tanyakan kepada pengguna rekening mana yang dimaksud atau apakah semuanya: ${names}.`,
          )
        : new AgentError(
            404,
            "ACCOUNT_NOT_FOUND",
            accounts.length
              ? `Tidak ada rekening dengan nama itu. Rekening yang ada: ${names}.`
              : "Pengguna belum memiliki rekening.",
          );
    }
    const id = Number(found[0].id);
    accountIds.add(id);
    return id;
  };
  const scopeOf = async (
    { accountId, accountName, allAccounts }: ScopeInput,
    context: any,
  ) => {
    const everything =
      accountId === undefined &&
      (allAccounts === true || searchKey(accountName) === "semua") &&
      context?.requestContext?.get("allowAllAccounts") === true;
    return everything
      ? { allAccounts: true as const }
      : { accountId: await findAccount({ accountId, accountName }, context) };
  };
  return {
    find_accounts: createTool({
      id: "find_accounts",
      description:
        "Daftar atau cari rekening (disebut juga kantong) milik pengguna beserta saldonya. Kosongkan query untuk melihat semua; isi hanya dengan nama atau nomor yang disebut pengguna. accountsAvailable adalah jumlah seluruh rekening: pengguna tidak punya rekening hanya jika nilainya 0.",
      inputSchema: z.object(lookup).strict(),
      outputSchema: z.object({
        ...lookupOutput,
        accountsAvailable: z.number().int(),
        items: z.array(
          scopedAccount.extend({
            accountNumberSuffix: z.string().optional(),
            balance: z.string().optional(),
          }),
        ),
      }),
      execute: async ({ query, offset }, context) => {
        const accounts = await client(context).accounts();
        const page = lookupPage(
          matchAccounts(accounts, query).map((account) => {
            const suffix = searchKey(account.accountNumber).slice(-4);
            const balance = accountBalance(account);
            return {
              id: Number(account.id),
              name: String(account.name || "Rekening").slice(0, 120),
              ...(suffix && { accountNumberSuffix: suffix }),
              ...(balance && { balance: decimalText(balance) }),
            };
          }),
          offset,
        );
        const state = discovery(context);
        page.items.forEach(({ id }) => state.accountIds.add(id));
        return { ...page, accountsAvailable: accounts.length };
      },
    }),
    get_balances: createTool({
      id: "get_balances",
      description:
        "Total saldo semua rekening beserta saldo tiap rekening saat ini. Pakai untuk pertanyaan saldo atau jumlah uang.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        currency: z.literal("IDR"),
        total: z.string(),
        accountCount: z.number().int(),
        items: z.array(scopedAccount.extend({ balance: z.string() })),
      }),
      execute: async (_input, context) => {
        const balances = await accountBalances(client(context));
        const state = discovery(context);
        balances.items.forEach(({ id }) => state.accountIds.add(id));
        return balances;
      },
    }),
    list_categories: createTool({
      id: "list_categories",
      description:
        "Cari kategori pada satu rekening untuk mendapatkan categoryId. Tidak membaca transaksi.",
      inputSchema: z
        .object({ accountId: scopeInput.accountId, accountName, ...lookup })
        .strict(),
      outputSchema: z.object({
        ...lookupOutput,
        items: z.array(
          z.object({
            id: z.number().int(),
            name: z.string(),
            direction: z.enum(["income", "expense"]).nullable(),
          }),
        ),
      }),
      execute: async ({ query, offset, ...scope }, context) => {
        const id = await findAccount(scope, context);
        const term = searchKey(query);
        const rows = await client(context).categories(id);
        return lookupPage(
          rows
            .filter(
              (row) => !term || searchKey(row.category_name).includes(term),
            )
            .map((row) => ({
              id: Number(row.id),
              name: String(row.category_name || "Kategori").slice(0, 120),
              direction:
                Number(row.category_type) === 1
                  ? ("income" as const)
                  : Number(row.category_type) === 2
                    ? ("expense" as const)
                    : null,
            })),
          offset,
        );
      },
    }),
    get_spending_summary: createTool({
      id: "get_spending_summary",
      description:
        "Total pemasukan, pengeluaran, neto, dan kategori terbesar untuk rentang tanggal inklusif, pada satu rekening (accountName atau accountId) atau semua rekening (allAccounts). Nominal hasil adalah desimal IDR.",
      inputSchema: z
        .object({ ...range, ...filters, ...scopeInput })
        .strict()
        .refine(validRange, "Tanggal awal harus sebelum akhir"),
      outputSchema: z.object({
        ...period,
        scope: transactionScope,
        transactionCount: z.number().int(),
        income: z.string(),
        expense: z.string(),
        net: z.string(),
        topCategories: z.array(categoryOutput),
        complete: z.literal(true),
      }),
      execute: async (
        { accountId, accountName, allAccounts, ...input },
        context,
      ) =>
        spendingSummary(
          client(context),
          {
            ...input,
            ...(await scopeOf({ accountId, accountName, allAccounts }, context)),
          },
          timezone(context),
        ),
    }),
    compare_periods: createTool({
      id: "compare_periods",
      description:
        "Bandingkan dua periode: selisih dan persentase pemasukan, pengeluaran, neto, dan kategori yang paling berubah. from/to adalah periode utama, previousFrom/previousTo pembandingnya. percent null berarti pembandingnya nol.",
      inputSchema: z
        .object({
          ...range,
          previousFrom: date,
          previousTo: date,
          direction: filters.direction,
          query: filters.query,
          ...scopeInput,
        })
        .strict()
        .refine(
          (value) =>
            validRange(value) && value.previousFrom <= value.previousTo,
          "Tanggal awal harus sebelum akhir",
        ),
      outputSchema: z.object({
        currency: z.literal("IDR"),
        scope: transactionScope,
        current: comparedPeriod,
        previous: comparedPeriod,
        income: changeOutput,
        expense: changeOutput,
        net: changeOutput,
        expenseCategories: z.array(
          z.object({
            name: z.string(),
            current: z.string(),
            previous: z.string(),
            difference: z.string(),
          }),
        ),
        complete: z.literal(true),
      }),
      execute: async (
        { accountId, accountName, allAccounts, ...input },
        context,
      ) =>
        comparePeriods(
          client(context),
          {
            ...input,
            ...(await scopeOf({ accountId, accountName, allAccounts }, context)),
          },
          timezone(context),
        ),
    }),
    list_transactions: createTool({
      id: "list_transactions",
      description:
        "Baca transaksi satu rekening (accountName atau accountId) pada periode inklusif, terbaru dulu. query mencari kata dalam nama transaksi. Maksimal 25 per halaman. Untuk total gunakan get_spending_summary.",
      inputSchema: z
        .object({
          ...range,
          ...filters,
          accountId: scopeInput.accountId,
          accountName,
          offset: z.number().int().min(0).max(10_000).default(0),
          limit: z.number().int().min(1).max(25).default(10),
        })
        .strict()
        .refine(validRange, "Tanggal awal harus sebelum akhir"),
      outputSchema: z.object({
        ...period,
        scope: transactionScope,
        total: z.number().int(),
        offset: z.number().int(),
        limit: z.number().int(),
        nextOffset: z.number().int().nullable(),
        items: z.array(
          z.object({
            id: z.number(),
            account: z.string(),
            category: z.string(),
            name: z.string(),
            date: z.string(),
            amount: z.string(),
            direction: z.enum(["income", "expense"]),
          }),
        ),
      }),
      execute: async ({ accountId, accountName, ...input }, context) =>
        listTransactions(
          client(context),
          {
            ...input,
            accountId: await findAccount({ accountId, accountName }, context),
          },
          timezone(context),
        ),
    }),
  };
}
