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
  Transaction,
} from "./financial-tracker.js";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TRANSACTIONS = 10_000;
const MAX_LOOKUP_ROWS = 1_000;
const permittedTools = {
  list_accounts: "AkunKeuangan",
  list_categories: "Category",
  list_transactions: "Transaction",
} as const;

type ToolName = keyof typeof permittedTools;
type JsonObject = Record<string, unknown>;
const ownedInput = z
  .object({ accountId: z.number().int().positive() })
  .strict();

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
  return async (path: string, query?: URLSearchParams): Promise<unknown> => {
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
): FinanceClient {
  const read = fetchFinance(session, signal);
  let permissions: Promise<ReturnType<typeof permissionIndex>> | undefined;
  let accountRead:
    Promise<{ id: number; name: string; accountNumber?: string }[]> | undefined;
  let lastTransactions:
    { accountId: number; rows: Promise<Transaction[]> } | undefined;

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

  const transactions = async (accountId: number) => {
    const query = new URLSearchParams({ idAkun: String(accountId) });
    const rows = rowsOf(await read("/api/v1/transaksikeuangan/lists", query));
    if (rows.length > MAX_TRANSACTIONS)
      throw new AgentError(
        422,
        "DATA_LIMIT",
        "Data melewati batas 10.000 transaksi per rekening.",
      );
    return rows.map((row): Transaction => {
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
      };
    });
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
    load: () => Promise<unknown[]>,
    accountId?: number,
  ) => {
    try {
      await assertView(name);
      if (accountId !== undefined) {
        await assertView("list_accounts");
        await assertOwnedAccount(accountId);
      }
      return { content: [], structuredContent: { rows: await load() } };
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
    () => permittedRead("list_accounts", accounts),
  );
  server.registerTool(
    "list_categories",
    { inputSchema: ownedInput, annotations },
    ({ accountId }) =>
      permittedRead("list_categories", () => categories(accountId), accountId),
  );
  server.registerTool(
    "list_transactions",
    { inputSchema: ownedInput, annotations },
    ({ accountId }) =>
      permittedRead(
        "list_transactions",
        () => transactions(accountId),
        accountId,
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
  ): Promise<Row[]> => {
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
    return data.rows as Row[];
  };

  return {
    accounts: () => call("list_accounts", {}),
    categories: (accountId) => call("list_categories", { accountId }),
    transactions(accountId) {
      if (lastTransactions?.accountId === accountId)
        return lastTransactions.rows;
      const rows = call<Transaction>("list_transactions", { accountId }).catch(
        (error) => {
          if (lastTransactions?.rows === rows) lastTransactions = undefined;
          throw error;
        },
      );
      lastTransactions = { accountId, rows };
      return rows;
    },
  };
}
