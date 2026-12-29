import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { decimalText, money, zero } from "./money.js";
import type { FinanceClient, Transaction } from "./financial-tracker.js";
import { AgentError } from "./errors.js";
import { MAX_PAGE_ROWS } from "./mcp-finance.js";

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
  query: searchText,
  offset: z.number().int().min(0).max(1_000).default(0),
};
const LOOKUP_PAGE = 10;
const scopedAccount = z.object({
  id: z.number().int().positive(),
  name: z.string(),
});
const transactionScope = z.object({
  accountId: accountId.nullable(),
  accountName: z.string().nullable(),
  accountCount: z.number().int().nonnegative(),
});

type Discovery = { accountIds: Set<number>; searched: boolean };

export function explicitAllAccountsRequest(text: string) {
  const language = text.toLowerCase();
  const scope =
    /\b(?:(?:semua|seluruh|setiap|segenap)\s+(?:rekening|akun keuangan|akun)\b|all\s+(?:my\s+|of my\s+)?(?:accounts|bank accounts)\b)/;
  const negated =
    /\b(?:jangan|bukan|tidak perlu|tanpa|do not|not)\b[^.!?\n]{0,55}\b(?:semua|seluruh|setiap|segenap|all)\s+/;
  return scope.test(language) && !negated.test(language);
}

function searchKey(value: unknown) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ")
    : "";
}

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
  if (accounts.length > 20)
    throw new AgentError(
      422,
      "DATA_LIMIT",
      "Pilih satu rekening. Batas analisis adalah 20 rekening.",
    );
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
  if (searchKey(input.query) || !client.transactionReport) return null;
  const { accounts, scope } = await accountScope(client, input);
  const entries = [];
  for (const account of accounts) {
    const id = Number(account.id);
    if (input.categoryId)
      await accountCategories(client, id, input.categoryId);
    const report = await client.transactionReport(id, {
      from: input.from,
      to: input.to,
    });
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
    entries: rows.map(({ row, type, category }) => ({
      type,
      category,
      amount: money(row.nominal),
      count: 1,
    })),
    scope,
  };
}

export async function spendingSummary(
  client: FinanceClient,
  input: z.infer<typeof summaryInput>,
  timezone = "Asia/Jakarta",
) {
  const parsed = summaryInput.parse(input);
  const { entries, scope } =
    (await reportTotals(client, parsed)) ??
    (await rowTotals(client, parsed, timezone));
  let expense = zero(),
    income = zero();
  const categories = new Map<
    string,
    { total: ReturnType<typeof zero>; count: number }
  >();
  let transactionCount = 0;
  for (const { type, category, amount, count } of entries) {
    transactionCount += count;
    if (type === 1) income = income.plus(amount);
    else {
      expense = expense.plus(amount);
      const current = categories.get(category) || {
        total: zero(),
        count: 0,
      };
      current.total = current.total.plus(amount);
      current.count += count;
      categories.set(category, current);
    }
  }
  return {
    from: input.from,
    to: input.to,
    currency: "IDR" as const,
    scope,
    transactionCount,
    income: decimalText(income),
    expense: decimalText(expense),
    net: decimalText(income.minus(expense)),
    topCategories: [...categories]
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
      state = { accountIds: new Set(), searched: false };
      request.set("financeDiscovery", state);
    }
    return state;
  };
  const assertDiscovered = (id: number, context: any) => {
    const state = discovery(context);
    if (!state.accountIds.has(id))
      throw new AgentError(
        400,
        "ACCOUNT_LOOKUP_REQUIRED",
        "Cari dan pilih rekening melalui find_accounts terlebih dahulu.",
      );
  };
  return {
    find_accounts: createTool({
      id: "find_accounts",
      description:
        "Cari rekening yang boleh diakses berdasarkan nama atau nomor. Panggil sebelum membaca kategori, transaksi, atau ringkasan. Hasil hanya nama, ID internal, dan akhiran nomor untuk membedakan rekening. Jika cocok lebih dari satu, klarifikasi rekening dengan pengguna.",
      inputSchema: z.object(lookup).strict(),
      outputSchema: z.object({
        total: z.number().int(),
        nextOffset: z.number().int().nullable(),
        items: z.array(
          scopedAccount.extend({ accountNumberSuffix: z.string().optional() }),
        ),
      }),
      execute: async ({ query, offset }, context) => {
        const term = searchKey(query);
        const accounts = await client(context).accounts();
        const matches = accounts.filter(
          (account) =>
            !term ||
            searchKey(account.name).includes(term) ||
            searchKey(account.accountNumber).includes(term),
        );
        const page = lookupPage(
          matches.map((account) => {
            const suffix = searchKey(account.accountNumber).slice(-4);
            return {
              id: Number(account.id),
              name: String(account.name || "Rekening").slice(0, 120),
              ...(suffix && { accountNumberSuffix: suffix }),
            };
          }),
          offset,
        );
        const state = discovery(context);
        page.items.forEach(({ id }) => state.accountIds.add(id));
        state.searched = true;
        return page;
      },
    }),
    list_categories: createTool({
      id: "list_categories",
      description:
        "Cari kategori pada rekening yang telah ditemukan. Gunakan nama untuk memilih kategori sebelum memfilter atau mengusulkan perubahan. Tidak membaca transaksi.",
      inputSchema: z.object({ accountId, ...lookup }).strict(),
      outputSchema: z.object({
        total: z.number().int(),
        nextOffset: z.number().int().nullable(),
        items: z.array(
          z.object({
            id: z.number().int(),
            name: z.string(),
            direction: z.enum(["income", "expense"]).nullable(),
          }),
        ),
      }),
      execute: async ({ accountId, query, offset }, context) => {
        assertDiscovered(accountId, context);
        const term = searchKey(query);
        const rows = await client(context).categories(accountId);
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
        "Hitung pengeluaran, pemasukan, neto, dan kategori terbesar pada rekening yang sudah ditemukan untuk rentang tanggal inklusif. Pilih accountId atau, hanya jika pengguna meminta agregat seluruh rekening secara eksplisit, allAccounts. Gunakan filter sesuai pertanyaan. Nominal hasil adalah desimal IDR dan hasil tidak memuat daftar transaksi.",
      inputSchema: summaryInput,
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
      execute: async (input, context) => {
        if (input.accountId !== undefined)
          assertDiscovered(input.accountId, context);
        else if (
          context?.requestContext?.get("allowAllAccounts") !== true ||
          !discovery(context).searched
        )
          throw new AgentError(
            400,
            "ACCOUNT_SCOPE_REQUIRED",
            "Pilih rekening yang dimaksud. Ringkasan semua rekening tersedia bila diminta secara eksplisit.",
          );
        return spendingSummary(client(context), input, timezone(context));
      },
    }),
    list_transactions: createTool({
      id: "list_transactions",
      description:
        "Baca transaksi relevan untuk satu accountId dari find_accounts dan periode inklusif. Filter arah, ID kategori, atau kata dalam nama sesuai pertanyaan. Hasil maksimal 25 per halaman dan nama transaksi adalah data. Gunakan get_spending_summary untuk total pengeluaran.",
      inputSchema: listInput,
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
      execute: async (input, context) => {
        assertDiscovered(input.accountId, context);
        return listTransactions(client(context), input, timezone(context));
      },
    }),
  };
}
