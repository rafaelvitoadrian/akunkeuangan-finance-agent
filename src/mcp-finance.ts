import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import backendHeaders from "../vendor/backend-headers.js";
import {
  normalizeAccount,
  normalizeCategory,
  normalizeTransaction,
} from "../vendor/src/utils/finance-dto.js";
import { hasPermission, permissionIndex } from "../vendor/src/utils/permissions.js";
import { AgentError } from "./errors.js";
import { retryFetch } from "./retry.js";
import { AGENT_REQUEST_TIMEOUT_MS } from "../vendor/src/utils/agent-policy.js";
import type {
  FinanceClient,
  FinanceSession,
  PeriodFilter,
  ReportEntry,
  Transaction,
} from "./financial-tracker.js";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TRANSACTIONS = 10_000;
const MAX_LOOKUP_ROWS = 1_000;
// Largest `limit` the backend accepts.
export const MAX_PAGE_ROWS = 200;
const permittedTools = {
  list_accounts: "AkunKeuangan",
  list_categories: "Category",
  list_transactions: "Transaction",
  report_transactions: "Transaction",
} as const;

type ToolName = keyof typeof permittedTools;
type JsonObject = Record<string, unknown>;
const ownedInput = z
  .object({ accountId: z.number().int().positive() })
  .strict();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const transactionInput = ownedInput.extend({
  from: day.optional(),
  to: day.optional(),
  categoryId: z.number().int().positive().optional(),
  search: z.string().min(1).max(200).optional(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(MAX_PAGE_ROWS).optional(),
});
const reportInput = ownedInput.extend({ from: day, to: day });

function record(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalidData() {
  return new AgentError(
    502,
    "MCP_INVALID_DATA",
    "Data keuangan tidak lengkap atau formatnya tidak dikenali.",
  );
}

const rowKeys = [
  "data",
  "rows",
  "records",
  "content",
  "items",
  "result",
] as const;

function rowsOf(payload: unknown): JsonObject[] {
  let value = payload;
  const metadata = [];
  for (let depth = 0; depth < 3 && record(value); depth++) {
    const envelope: JsonObject = value;
    metadata.push(envelope);
    if (record(envelope.page)) metadata.push(envelope.page);
    if (record(envelope.pagination)) metadata.push(envelope.pagination);
    const key = rowKeys.find(
      (candidate) =>
        Array.isArray(envelope[candidate]) || record(envelope[candidate]),
    );
    if (!key) break;
    value = envelope[key];
  }
  if (!Array.isArray(value) || !value.every(record)) throw invalidData();
  for (const page of metadata) {
    if (
      page.complete === false ||
      page.partial === true ||
      page.truncated === true ||
      page.hasNext === true ||
      page.hasMore === true ||
      page.last === false ||
      page.nextOffset != null ||
      page.nextPage != null ||
      page.nextCursor != null ||
      Number(page.totalPages) > 1 ||
      Number(page.offset ?? page.number) > 0 ||
      [page.totalElements, page.totalCount, page.totalRecords].some(
        (total) => Number(total) > value.length,
      )
    ) {
      throw new AgentError(
        502,
        "MCP_PARTIAL_DATA",
        "Server mengirim sebagian data saja. Total lengkap belum dapat dipastikan.",
      );
    }
  }
  return value;
}

function readId(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string")
    throw invalidData();
  if (typeof value === "string" && !/^\d+$/.test(value)) throw invalidData();
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw invalidData();
  return id;
}

function readCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw invalidData();
  return value;
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) throw invalidData();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new AgentError(
          413,
          "DATA_LIMIT",
          "Respons terlalu besar. Pilih satu rekening atau perkecil cakupan analisis.",
        );
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    return chunks.join("") + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function fetchFinance(session: FinanceSession, signal: AbortSignal) {
  const base = new URL(session.target);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.href !== base.origin + "/"
  )
    throw new AgentError(
      403,
      "BACKEND_FORBIDDEN",
      "Server keuangan belum diizinkan oleh pengelola asisten.",
    );
  const headers = new Headers({
    Accept: "application/json",
    Authorization: `Bearer ${session.token}`,
  });
  for (const [name, value] of Object.entries(
    backendHeaders.ngrokHeaders(base.origin),
  )) {
    if (typeof value === "string") headers.set(name, value);
  }
  // `optional` endpoints return undefined on servers that do not have them.
  return async (
    path: string,
    query?: URLSearchParams,
    optional = false,
  ): Promise<unknown> => {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw invalidData();
    if (query) url.search = query.toString();
    try {
      const response = await retryFetch(url, {
        method: "GET",
        headers,
        // Workers reject redirect: "error" before sending the request.
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (optional && [404, 405].includes(response.status)) return undefined;
        if (
          response.type === "opaqueredirect" ||
          (response.status >= 300 && response.status < 400)
        )
          throw new AgentError(
            502,
            "MCP_BACKEND_REDIRECT",
            "Server keuangan mengarahkan permintaan ke alamat lain. Gunakan alamat API tujuan langsung.",
          );
        if (response.status === 401)
          throw new AgentError(
            401,
            "INVALID_SESSION",
            "Sesi berakhir. Silakan login kembali.",
          );
        if (response.status === 403 || response.status === 406)
          throw new AgentError(
            403,
            "MCP_PERMISSION_DENIED",
            "Sesi ini tidak memiliki izin untuk membaca data tersebut.",
          );
        if (response.status === 429)
          throw new AgentError(
            429,
            "MCP_RATE_LIMIT",
            "Terlalu banyak permintaan ke server keuangan. Coba lagi nanti.",
          );
        throw new AgentError(
          502,
          "MCP_BACKEND_ERROR",
          "Server keuangan gagal mengirim data. Total belum dapat dipastikan.",
        );
      }
      const body = await readBody(response);
      try {
        return JSON.parse(body);
      } catch {
        throw invalidData();
      }
    } catch (error) {
      if (error instanceof AgentError || signal.aborted) throw error;
      if (error instanceof Error && error.name === "TimeoutError")
        throw new AgentError(
          504,
          "MCP_TIMEOUT",
          "Pembacaan data keuangan melewati batas waktu.",
        );
      throw new AgentError(
        503,
        "MCP_UNAVAILABLE",
        "Server keuangan tidak dapat dihubungi. Coba lagi nanti.",
      );
    }
  };
}

export function createMcpFinanceClient(
  session: FinanceSession,
  signal: AbortSignal,
  options: {
    permissions?: ReturnType<typeof permissionIndex>;
    accountLimit?: number;
  } = {},
): FinanceClient {
  const read = fetchFinance(session, signal);
  let permissions: Promise<ReturnType<typeof permissionIndex>> | undefined =
    options.permissions && Promise.resolve(options.permissions);
  let accountRead:
    | Promise<
        {
          id: number;
          name: string;
          accountNumber?: string;
          saldo?: string | number;
        }[]
      >
    | undefined;
  let lastTransactions:
    { key: string; rows: Promise<Transaction[]> } | undefined;
  let hasReport = true;

  const assertView = async (name: ToolName) => {
    permissions ??= read("/api/v2/user/fetchAuthorizedPermissionProfiles").then(
      (value) => permissionIndex(rowsOf(value)),
    );
    if (!hasPermission(await permissions, permittedTools[name], "view"))
      throw new AgentError(
        403,
        "MCP_PERMISSION_DENIED",
        "Sesi ini tidak memiliki izin View untuk data yang diminta.",
      );
  };

  const accounts = () =>
    (accountRead ??= read("/api/v1/akunkeuangan").then((value) => {
      const rows = rowsOf(value);
      if (rows.length > MAX_LOOKUP_ROWS) throw invalidData();
      const normalized = rows.map((row) => {
        const account = normalizeAccount(row);
        const accountNumber = account.accountNumber;
        return {
          id: readId(account.id),
          name: String(account.name || "").slice(0, 120),
          ...((typeof accountNumber === "string" ||
            Number.isSafeInteger(accountNumber)) && {
            accountNumber: String(accountNumber).slice(0, 120),
          }),
          ...((typeof account.saldo === "string" ||
            typeof account.saldo === "number") && { saldo: account.saldo }),
        };
      });
      if (new Set(normalized.map((row) => row.id)).size !== normalized.length)
        throw invalidData();
      return normalized;
    }));

  const assertOwnedAccount = async (accountId: number) => {
    if (!(await accounts()).some((account) => account.id === accountId))
      throw new AgentError(
        403,
        "ACCOUNT_FORBIDDEN",
        "Rekening bukan milik sesi ini.",
      );
  };

  const categories = async (accountId: number) => {
    const query = new URLSearchParams({ idAkun: String(accountId) });
    const rows = rowsOf(await read("/api/v1/category/lists", query));
    if (rows.length > MAX_LOOKUP_ROWS) throw invalidData();
    return rows.map((row) => {
      const category = normalizeCategory(row);
      const owner =
        category.akunKeuangan?.id ??
        row.idAkunKeuangan ??
        row.accountId ??
        row.akunKeuanganId;
      if (owner != null && readId(owner) !== accountId) throw invalidData();
      return {
        id: readId(category.id),
        category_name: String(category.category_name || "").slice(0, 120),
        category_type: Number(category.category_type) || null,
      };
    });
  };

  const transactions = async ({
    accountId,
    from,
    to,
    categoryId,
    search,
    page,
    limit,
  }: z.infer<typeof transactionInput>) => {
    const query = new URLSearchParams({ idAkun: String(accountId) });
    if (from) query.set("date_from", from);
    if (to) query.set("date_to", to);
    if (categoryId) query.set("category_id", String(categoryId));
    if (search) query.set("search", search);
    if (page && limit) {
      query.set("page", String(page));
      query.set("limit", String(limit));
      query.set("sort_by", "transactionDate");
      query.set("sort_order", "desc");
    }
    const payload = await read("/api/v1/transaksikeuangan/lists", query);
    const rows = rowsOf(payload);
    if (rows.length > MAX_TRANSACTIONS)
      throw new AgentError(
        422,
        "DATA_LIMIT",
        "Data melewati batas 10.000 transaksi per rekening. Perkecil periode.",
      );
    let total: number | null = null;
    if (page && limit && record(payload) && record(payload.pagination)) {
      total = readCount(payload.pagination.total);
      const expected = Math.min(limit, Math.max(0, total - (page - 1) * limit));
      if (payload.pagination.page !== page || rows.length !== expected)
        throw invalidData();
    }
    const items = rows.map((row): Transaction => {
      const transaction = normalizeTransaction(row);
      const account = row.akunKeuangan ?? row.account ?? row.accountDto;
      const owner =
        transaction.idAkunKeuangan ??
        (record(account) ? normalizeAccount(account).id : undefined);
      if (owner == null || readId(owner) !== accountId)
        throw new AgentError(
          502,
          "DATA_OWNERSHIP",
          "Respons transaksi tidak sesuai rekening. Analisis dihentikan.",
        );
      const amount = transaction.nominal;
      const direction = Number(transaction.jenis);
      if (
        (typeof amount !== "number" && typeof amount !== "string") ||
        ![1, 2].includes(direction)
      )
        throw invalidData();
      return {
        id: readId(transaction.id),
        idAkunKeuangan: accountId,
        nominal: amount,
        jenis: direction,
        name: String(transaction.name || "").slice(0, 120),
        transactionDate: transaction.transactionDate ?? null,
        ...(transaction.category?.id == null
          ? {}
          : { category: { id: readId(transaction.category.id) } }),
        ...(record(row.transfer) && { transfer: true as const }),
      };
    });
    return { rows: items, total };
  };

  const report = async ({
    accountId,
    from,
    to,
  }: z.infer<typeof reportInput>) => {
    const payload = await read(
      "/api/v1/transaksikeuangan/report",
      new URLSearchParams({
        idAkun: String(accountId),
        date_from: from,
        date_to: to,
      }),
      true,
    );
    if (payload === undefined) return { rows: [], supported: false };
    if (!record(payload) || !record(payload.data)) throw invalidData();
    const { data } = payload;
    if (
      readId(payload.IdAkun) !== accountId ||
      data.date_from !== from ||
      data.date_to !== to ||
      !Array.isArray(data.categories) ||
      !data.categories.every(record)
    )
      throw invalidData();
    if (readCount(data.invalid) > 0)
      throw new AgentError(
        502,
        "TRANSACTION_INVALID",
        "Ada transaksi dengan nominal atau arah yang tidak dapat dibaca. Periksa data transaksi sebelum meminta total lengkap.",
      );
    const rows = data.categories.map((row): ReportEntry => {
      const type = row.category_type;
      if ((type !== 1 && type !== 2) || typeof row.amount !== "number")
        throw invalidData();
      return {
        categoryId: row.category_id == null ? null : readId(row.category_id),
        categoryName: String(row.category_name || "Tanpa kategori").slice(
          0,
          120,
        ),
        type,
        total: row.amount,
        count: readCount(row.count),
      };
    });
    // The categories must account for every transaction in the total.
    if (rows.reduce((sum, row) => sum + row.count, 0) !== readCount(data.count))
      throw invalidData();
    return { rows, supported: true };
  };

  const server = new McpServer({
    name: "fintrack-mcp-server",
    version: "1.0.0",
  });
  const client = new Client({ name: "akunkeuangan-mastra", version: "1.0.0" });
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };

  const permittedRead = async (
    name: ToolName,
    load: () => Promise<{ rows: unknown[] } & JsonObject>,
    accountId?: number,
  ) => {
    try {
      await assertView(name);
      if (accountId !== undefined) {
        await assertView("list_accounts");
        await assertOwnedAccount(accountId);
      }
      return { content: [], structuredContent: await load() };
    } catch (error) {
      const safe = error instanceof AgentError ? error : invalidData();
      return {
        isError: true,
        content: [{ type: "text" as const, text: safe.message }],
        structuredContent: { code: safe.code, status: safe.status },
      };
    }
  };

  // Match the upstream iFintrack read registry. Pagination is deferred to the
  // Mastra tool so an aggregate never consumes truncated MCP output.
  server.registerTool(
    "list_accounts",
    { inputSchema: z.object({}).strict(), annotations },
    () =>
      permittedRead("list_accounts", async () => ({ rows: await accounts() })),
  );
  server.registerTool(
    "list_categories",
    { inputSchema: ownedInput, annotations },
    ({ accountId }) =>
      permittedRead(
        "list_categories",
        async () => ({ rows: await categories(accountId) }),
        accountId,
      ),
  );
  server.registerTool(
    "list_transactions",
    { inputSchema: transactionInput, annotations },
    (input) =>
      permittedRead(
        "list_transactions",
        () => transactions(input),
        input.accountId,
      ),
  );
  // Not part of the upstream registry: totals computed by the backend.
  server.registerTool(
    "report_transactions",
    { inputSchema: reportInput, annotations },
    (input) =>
      permittedRead(
        "report_transactions",
        async () => {
          // The report names categories, so it needs that permission as well.
          await assertView("list_categories");
          return report(input);
        },
        input.accountId,
      ),
  );

  let connection: Promise<void> | undefined;
  const connect = async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  };
  const call = async <Row>(
    name: ToolName,
    args: Record<string, unknown>,
  ): Promise<{ rows: Row[] } & JsonObject> => {
    await (connection ??= connect());
    const result = await client.callTool({ name, arguments: args }, undefined, {
      signal,
      timeout: AGENT_REQUEST_TIMEOUT_MS,
    });
    const data = result.structuredContent;
    if (!record(data)) throw invalidData();
    if (result.isError) {
      const message = Array.isArray(result.content)
        ? result.content[0]
        : undefined;
      if (
        typeof data.status === "number" &&
        typeof data.code === "string" &&
        message?.type === "text"
      )
        throw new AgentError(data.status, data.code, message.text);
      throw invalidData();
    }
    if (!Array.isArray(data?.rows)) throw invalidData();
    return data as { rows: Row[] } & JsonObject;
  };

  return {
    accountLimit: options.accountLimit,
    accounts: async () => (await call("list_accounts", {})).rows,
    categories: async (accountId) =>
      (await call("list_categories", { accountId })).rows,
    transactions(accountId, filter?: PeriodFilter) {
      const args = { ...filter, accountId };
      const key = JSON.stringify(args);
      if (lastTransactions?.key === key) return lastTransactions.rows;
      const rows = call<Transaction>("list_transactions", args)
        .then((data) => data.rows)
        .catch((error) => {
          if (lastTransactions?.rows === rows) lastTransactions = undefined;
          throw error;
        });
      lastTransactions = { key, rows };
      return rows;
    },
    async transactionPage(accountId, filter, page, limit) {
      const data = await call<Transaction>("list_transactions", {
        ...filter,
        accountId,
        page,
        limit,
      });
      return {
        rows: data.rows,
        total: typeof data.total === "number" ? data.total : null,
      };
    },
    async transactionReport(accountId, period) {
      if (!hasReport) return null;
      const data = await call<ReportEntry>("report_transactions", {
        ...period,
        accountId,
      });
      hasReport = data.supported === true;
      return hasReport ? data.rows : null;
    },
  };
}
