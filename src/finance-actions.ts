import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import mcp from "../vendor/mcp.js";
import { hasPermission, toolMenu } from "../vendor/src/utils/permissions.js";
import { readPermissions } from "./access.js";
import { AgentError } from "./errors.js";
import type { FinanceSession } from "./financial-tracker.js";
import { boundedJson } from "./security.js";
import { mayAutoApprove } from "../vendor/src/utils/agent-policy.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2_000);
const direction = z.union([z.literal(1), z.literal(2)]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/);
const txn = {
  name,
  description: description.optional(),
  // The same bounds as the backend.
  amount: z.number().positive().max(1e13).multipleOf(0.01),
  type: direction,
  date,
  categoryId: id.nullable().optional(),
};
const change = z.discriminatedUnion("tool", [
  z.strictObject({
    tool: z.literal("create_account"),
    arguments: z.strictObject({
      name,
      description: description.optional(),
      accountType: z.number().int().min(0).max(999).default(1),
    }),
  }),
  z.strictObject({
    tool: z.literal("update_account"),
    arguments: z.strictObject({
      accountId: id,
      name: name.optional(),
      description: description.optional(),
    }),
  }),
  z.strictObject({
    tool: z.literal("create_category"),
    arguments: z.strictObject({ accountId: id, name, type: direction }),
  }),
  z.strictObject({
    tool: z.literal("update_category"),
    arguments: z.strictObject({ accountId: id, categoryId: id, name }),
  }),
  z.strictObject({
    tool: z.literal("create_transaction"),
    arguments: z.strictObject({
      accountId: id,
      ...txn,
      externalReference: z.string().trim().max(200).optional(),
    }),
  }),
  z.strictObject({
    tool: z.literal("update_transaction"),
    arguments: z.strictObject({
      ...z.object(txn).partial().shape,
      accountId: id,
      transactionId: id,
    }),
  }),
]);
type Change = z.output<typeof change>;
const tools = [
  "create_account",
  "update_account",
  "create_category",
  "update_category",
  "create_transaction",
  "update_transaction",
] as const;
// Deliberately lenient: models often fill every field with a placeholder. The
// strict schema above runs after the fields that do not belong are removed.
// Numbers written as text and fields placed next to `arguments` are accepted too.
const number = z.union([z.number(), z.string()]);
const proposalInput = z.looseObject({
  tool: z.enum(tools),
  arguments: z.object({
    accountId: number
      .nullable()
      .optional()
      .describe("ID rekening; wajib untuk semua kecuali create_account"),
    categoryId: number
      .nullable()
      .optional()
      .describe("Wajib untuk update_category; opsional untuk transaksi"),
    transactionId: number
      .nullable()
      .optional()
      .describe("Wajib untuk update_transaction"),
    name: z.string().nullable().optional().describe("Nama yang disimpan"),
    description: z.string().nullable().optional().describe("Keterangan"),
    amount: number.nullable().optional().describe("Nominal transaksi"),
    type: number
      .nullable()
      .optional()
      .describe("Kategori/transaksi: 1=pemasukan, 2=pengeluaran"),
    date: z
      .string()
      .nullable()
      .optional()
      .describe("Waktu transaksi YYYY-MM-DDTHH:mm:ss"),
    accountType: number
      .nullable()
      .optional()
      .describe("Hanya create_account; biarkan kosong bila tidak disebut"),
    externalReference: z.string().nullable().optional(),
  })
    .partial()
    .optional(),
});

const fieldNames: Record<string, string> = {
  accountId: "accountId (rekening, dari find_accounts)",
  categoryId: "categoryId (kategori, dari list_categories)",
  transactionId: "transactionId (transaksi, dari list_transactions)",
  name: "name (nama, 1-120 karakter)",
  description: "description (keterangan, maksimal 2.000 karakter)",
  amount: "amount (nominal, lebih dari 0, maksimal 2 angka desimal)",
  type: "type (1=pemasukan, 2=pengeluaran)",
  date: "date (waktu transaksi, YYYY-MM-DDTHH:mm:ss)",
  accountType: "accountType (jenis rekening, 0-999)",
  externalReference: "externalReference (maksimal 200 karakter)",
};

const numeric = /^(accountId|categoryId|transactionId|amount|type|accountType)$/;

/** Text a model sends for a number or a time. "25.000" is ambiguous and stays. */
function normalized(key: string, value: unknown) {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (numeric.test(key))
    return /^\d{1,16}(\.\d{1,2})?$/.test(text) ? Number(text) : value;
  if (key !== "date") return value;
  // A day without a time is shown as noon in the preview, which the user checks.
  return /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T12:00`
    : text.replace(/^(\d{4}-\d{2}-\d{2}) (?=\d{2}:)/, "$1T");
}

/** Keeps the fields the chosen change uses, or names the ones to correct. */
export function parseChange(input: z.output<typeof proposalInput>) {
  const definition = change.options.find(
    (option) => option.shape.tool.value === input.tool,
  )!;
  const allowed = definition.shape.arguments.shape as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  const ignored: string[] = [];
  const { tool: _, arguments: nested, ...flat } = input as Record<string, unknown>;
  for (const [key, given] of Object.entries({ ...flat, ...(nested as object) })) {
    const value = normalized(key, given);
    const placeholder =
      value === undefined ||
      // null removes the category of an existing transaction.
      (value === null &&
        !(key === "categoryId" && input.tool === "update_transaction")) ||
      (value === 0 && key.endsWith("Id")) ||
      (typeof value === "string" && !value.trim() && key !== "description");
    if (placeholder) continue;
    if (key in allowed) kept[key] = value;
    else ignored.push(key);
  }
  const parsed = change.safeParse({ tool: input.tool, arguments: kept });
  if (!parsed.success) {
    const fields = [
      ...new Set(parsed.error.issues.map(({ path }) => String(path[1] ?? ""))),
    ].filter((field) => field in fieldNames);
    throw new AgentError(
      422,
      "CHANGE_INVALID",
      `Usulan ${input.tool} belum sesuai. Lengkapi atau perbaiki: ${
        fields.map((field) => fieldNames[field]).join("; ") || "isi usulan"
      }.`,
    );
  }
  return { change: parsed.data, ignored };
}
type Status =
  "pending" | "applying" | "applied" | "declined" | "unknown" | "expired";
type Key = { id: string; resource: string; threadId: string };
type Proposal = Key & {
  change: Change;
  fingerprint: string;
  expiresAt: number;
  status: Status;
  continuationStarted?: boolean;
  /** Why the server refused to save the change. */
  reason?: string;
};

export interface FinanceActionStore {
  put(proposal: Proposal): Promise<void>;
  get(key: Key): Promise<Proposal | null>;
  transition(
    key: Key,
    from: Status,
    to: Status,
    reason?: string,
  ): Promise<boolean>;
  claimContinuation(key: Key): Promise<boolean>;
  deleteThread(resource: string, threadId: string): Promise<void>;
  /** Deletes every proposal that expired before the given time. */
  prune(before: number): Promise<void>;
}

export function localFinanceActions(): FinanceActionStore {
  const records = new Map<string, Proposal>();
  const continued = new Set<string>();
  const get = (key: Key) => {
    const proposal = records.get(key.id);
    return proposal?.resource === key.resource &&
      proposal.threadId === key.threadId
      ? proposal
      : null;
  };
  return {
    async deleteThread(resource, threadId) {
      for (const [id, proposal] of records) {
        if (proposal.resource === resource && proposal.threadId === threadId) {
          records.delete(id);
          continued.delete(id);
        }
      }
    },
    async prune(before) {
      for (const item of records.values()) {
        if (item.expiresAt < before) records.delete(item.id);
      }
    },
    async put(proposal) {
      records.set(proposal.id, proposal);
    },
    async get(key) {
      return get(key);
    },
    async transition(key, from, to, reason) {
      const proposal = get(key);
      if (
        proposal?.status !== from ||
        (from === "pending" &&
          to === "applying" &&
          proposal.expiresAt <= Date.now())
      )
        return false;
      records.set(key.id, { ...proposal, status: to, reason });
      return true;
    },
    async claimContinuation(key) {
      const proposal = get(key);
      if (proposal?.status !== "applied" || continued.has(key.id)) return false;
      continued.add(key.id);
      records.set(key.id, { ...proposal, continuationStarted: true });
      return true;
    },
  };
}

export function d1FinanceActions(db: D1Database): FinanceActionStore {
  return {
    async deleteThread(resource, threadId) {
      await db
        .prepare(
          "DELETE FROM agent_finance_actions WHERE resource = ? AND thread_id = ?",
        )
        .bind(resource, threadId)
        .run();
    },
    async prune(before) {
      await db
        .prepare("DELETE FROM agent_finance_actions WHERE expires_at < ?")
        .bind(before)
        .run();
    },
    async put(proposal) {
      await db
        .prepare(
          `INSERT INTO agent_finance_actions
        (id, resource, thread_id, payload, status, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          proposal.id,
          proposal.resource,
          proposal.threadId,
          JSON.stringify({
            change: proposal.change,
            fingerprint: proposal.fingerprint,
          }),
          proposal.status,
          proposal.expiresAt,
        )
        .run();
    },
    async get(key) {
      const row = await db
        .prepare(
          `SELECT payload, status, expires_at, continuation_started, reason FROM agent_finance_actions
        WHERE id = ? AND resource = ? AND thread_id = ?`,
        )
        .bind(key.id, key.resource, key.threadId)
        .first<{
          payload: string;
          status: Status;
          expires_at: number;
          continuation_started: number;
          reason: string | null;
        }>();
      return row
        ? {
            ...key,
            ...JSON.parse(row.payload),
            status: row.status,
            expiresAt: row.expires_at,
            continuationStarted: row.continuation_started === 1,
            ...(row.reason ? { reason: row.reason } : {}),
          }
        : null;
    },
    async transition(key, from, to, reason) {
      const result = await db
        .prepare(
          `UPDATE agent_finance_actions SET status = ?, reason = ?
        WHERE id = ? AND resource = ? AND thread_id = ? AND status = ?
        AND (? = 0 OR expires_at > ?)`,
        )
        .bind(
          to,
          reason ?? null,
          key.id,
          key.resource,
          key.threadId,
          from,
          Number(from === "pending" && to === "applying"),
          Date.now(),
        )
        .run();
      return result.meta.changes === 1;
    },
    async claimContinuation(key) {
      const result = await db
        .prepare(
          `UPDATE agent_finance_actions SET continuation_started = 1
        WHERE id = ? AND resource = ? AND thread_id = ? AND status = 'applied' AND continuation_started = 0`,
        )
        .bind(key.id, key.resource, key.threadId)
        .run();
      return result.meta.changes === 1;
    },
  };
}

async function checkPermissions(
  session: FinanceSession & { signal: AbortSignal },
  tool: Change["tool"],
) {
  const permissions = await readPermissions(session, session.signal);
  if (
    !hasPermission(permissions, "ai", "initiate") ||
    !hasPermission(permissions, toolMenu(tool), "initiate")
  )
    throw new AgentError(
      403,
      "CHANGE_FORBIDDEN",
      "Sesi ini tidak memiliki izin untuk perubahan tersebut.",
    );
}

/** A sentence about a failed request that is safe to show, if there is one. */
function refusal(error: any): string | undefined {
  if (!error?.expected) return undefined;
  switch (error.status) {
    case undefined:
      return String(error.message).slice(0, 300);
    case 401:
      return "Sesi berakhir. Silakan login kembali.";
    case 403:
    case 406:
      return "Akun Anda tidak memiliki izin untuk perubahan ini.";
    case 404:
      return "Data tujuan tidak ditemukan.";
  }
  if (error.status >= 500) return undefined;
  const details = String(error.details || "").trim();
  // Only a plain sentence, never markup or a technical dump.
  return /^[^<>{}\n]{1,300}$/.test(details)
    ? details
    : `Server menolak isi perubahan (kode ${error.status}).`;
}

export function createFinanceActionContext(
  actions: FinanceActionStore,
  session: FinanceSession,
  threadId: string,
  signal: AbortSignal,
) {
  const context = { ...session, signal };
  let proposed = false;
  return async (input: Change) => {
    if (proposed)
      throw new AgentError(
        409,
        "CHANGE_ALREADY_PREPARED",
        "Tinjau usulan perubahan yang sudah ada.",
      );
    proposed = true;
    try {
      await checkPermissions(context, input.tool);
      let preview;
      try {
        preview = await mcp.prepareFinanceChange(
          context,
          input.tool,
          input.arguments,
        );
      } catch (error) {
        throw new AgentError(
          422,
          "CHANGE_PREVIEW_UNAVAILABLE",
          `Usulan belum bisa disiapkan. ${refusal(error) || "Periksa rekening, data tujuan, serta nilai yang akan diubah."}`,
        );
      }
      const proposalId = crypto.randomUUID();
      await actions.put({
        id: proposalId,
        resource: session.resource,
        threadId,
        status: "pending",
        change: input,
        fingerprint: preview.fingerprint,
        expiresAt: preview.expiresAt,
      });
      return {
        proposalId,
        tool: input.tool,
        title: preview.title,
        expiresAt: preview.expiresAt,
        summary: preview.entries.map(([label, value]) => ({
          label: String(label),
          value: String(value ?? ""),
        })),
      };
    } catch (error) {
      proposed = false;
      throw error;
    }
  };
}

export function financeActionTools() {
  return {
    prepare_finance_change: createTool({
      id: "prepare_finance_change",
      description:
        "Siapkan pratinjau tambah atau edit rekening, kategori, atau transaksi. Isi hanya field yang diperlukan, dengan ID dari hasil tool. Pratinjau belum menyimpan apa pun: jangan klaim tersimpan sebelum ada konfirmasi sistem. ignoredFields berisi field yang tidak dipakai.",
      inputSchema: proposalInput,
      execute: async (input, context) => {
        const prepare = context?.requestContext?.get("financeActions") as
          ReturnType<typeof createFinanceActionContext> | undefined;
        if (!prepare)
          throw new AgentError(
            503,
            "CHANGES_DISABLED",
            "Perubahan data belum tersedia pada sesi ini.",
          );
        const { change, ignored } = parseChange(input);
        return {
          ...(await prepare(change)),
          ...(ignored.length ? { ignoredFields: ignored } : {}),
        };
      },
    }),
  };
}

const decision = z.strictObject({
  decision: z.enum(["approve", "decline"]),
  automatic: z.boolean().optional(),
});
function statusResponse(proposal: Proposal) {
  const expired = proposal.expiresAt <= Date.now();
  const status =
    expired && proposal.status === "pending"
      ? "expired"
      : expired && proposal.status === "applying"
        ? "unknown"
        : proposal.status;
  const messages: Partial<Record<Status, string>> = {
    applied: "Perubahan berhasil disimpan.",
    declined: proposal.reason
      ? `Perubahan tidak disimpan. ${proposal.reason}`
      : "Usulan dibatalkan.",
    applying: "Perubahan sedang dikirim ke server.",
    unknown:
      "Hasil simpan belum dapat dipastikan. Periksa data di aplikasi sebelum mengajukan ulang.",
    expired: "Pratinjau kedaluwarsa atau data berubah. Minta pratinjau baru.",
  };
  return Response.json(
    {
      status,
      ...(messages[status] ? { message: messages[status] } : {}),
      ...(proposal.reason ? { reason: proposal.reason } : {}),
      ...(status === "applied"
        ? { continuationStarted: Boolean(proposal.continuationStarted) }
        : {}),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function handleFinanceAction({
  request,
  session,
  threadId,
  proposalId,
  signal,
  actions,
  approvalMode = "ask",
}: {
  request: Request;
  session: FinanceSession;
  threadId: string;
  proposalId: string;
  signal: AbortSignal;
  actions: FinanceActionStore;
  approvalMode?: string;
}) {
  const key = { id: proposalId, resource: session.resource, threadId };
  const read = async () => {
    const proposal = await actions.get(key);
    if (!proposal)
      throw new AgentError(
        404,
        "CHANGE_NOT_FOUND",
        "Usulan tidak ditemukan pada percakapan ini.",
      );
    return proposal;
  };
  const current = await read();
  if (request.method === "GET") return statusResponse(current);
  const parsed = decision.safeParse(await boundedJson(request));
  if (!parsed.success)
    throw new AgentError(
      400,
      "INVALID_DECISION",
      "Keputusan usulan tidak valid.",
    );
  if (current.status !== "pending" || current.expiresAt <= Date.now())
    return statusResponse(current);
  if (parsed.data.decision === "decline") {
    await actions.transition(key, "pending", "declined");
    return statusResponse(await read());
  }
  if (
    parsed.data.automatic &&
    !mayAutoApprove(approvalMode, current.change.tool)
  )
    throw new AgentError(
      403,
      "APPROVAL_REQUIRED",
      "Mode chat ini meminta persetujuan Anda untuk perubahan tersebut.",
    );
  const context = { ...session, signal };
  await checkPermissions(context, current.change.tool);
  let preview;
  try {
    preview = await mcp.prepareFinanceChange(
      context,
      current.change.tool,
      current.change.arguments,
      current.expiresAt,
    );
  } catch {
    throw new AgentError(
      409,
      "CHANGE_REVIEW_UNAVAILABLE",
      "Data terbaru belum dapat diperiksa. Muat ulang status usulan sebelum melanjutkan.",
    );
  }
  if (preview.fingerprint !== current.fingerprint) {
    await actions.transition(key, "pending", "expired");
    return statusResponse(await read());
  }
  // Claim before sending a write so an interrupted response cannot trigger a duplicate.
  if (!(await actions.transition(key, "pending", "applying")))
    return statusResponse(await read());
  let status: Status = "unknown";
  let reason: string | undefined;
  try {
    const result = await mcp.applyPreparedFinanceChange(context, preview);
    if (!result?.error && result?.success !== false && result?.ok !== false)
      status = "applied";
  } catch (error: any) {
    // A refusal means nothing was saved. A timeout or a server error does not
    // tell us whether the backend committed the change.
    if (error?.status === 401 || error?.status === 429) {
      await actions.transition(key, "applying", "pending");
      throw error.status === 401
        ? new AgentError(
            401,
            "INVALID_SESSION",
            "Sesi berakhir sebelum perubahan disimpan. Silakan login kembali.",
          )
        : new AgentError(
            429,
            "MCP_RATE_LIMIT",
            "Server sedang membatasi permintaan. Perubahan belum disimpan; coba setujui lagi nanti.",
          );
    }
    if (error?.status >= 300 && error.status < 500 && error.status !== 408) {
      status = "declined";
      reason = refusal(error);
    }
  }
  await actions.transition(key, "applying", status, reason);
  return statusResponse(await read());
}
