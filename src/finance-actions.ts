import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import mcp from "../vendor/mcp.js";
import {
  hasPermission,
  permissionIndex,
  toolMenu,
} from "../vendor/src/utils/permissions.js";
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
  amount: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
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
const proposalInput = z.strictObject({
  tool: z.enum([
    "create_account",
    "update_account",
    "create_category",
    "update_category",
    "create_transaction",
    "update_transaction",
  ]),
  arguments: z.strictObject({
    ...z.object(txn).partial().shape,
    accountId: id.optional(),
    transactionId: id.optional(),
    accountType: z.number().int().min(0).max(999).optional(),
    externalReference: z.string().trim().max(200).optional(),
  }),
});
type Status =
  "pending" | "applying" | "applied" | "declined" | "unknown" | "expired";
type Key = { id: string; resource: string; threadId: string };
type Proposal = Key & {
  change: Change;
  fingerprint: string;
  expiresAt: number;
  status: Status;
  continuationStarted?: boolean;
};

export interface FinanceActionStore {
  put(proposal: Proposal): Promise<void>;
  get(key: Key): Promise<Proposal | null>;
  transition(key: Key, from: Status, to: Status): Promise<boolean>;
  claimContinuation(key: Key): Promise<boolean>;
  deleteThread(resource: string, threadId: string): Promise<void>;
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
    async put(proposal) {
      for (const item of records.values()) {
        if (item.expiresAt < Date.now() - 86_400_000) records.delete(item.id);
      }
      records.set(proposal.id, proposal);
    },
    async get(key) {
      return get(key);
    },
    async transition(key, from, to) {
      const proposal = get(key);
      if (
        proposal?.status !== from ||
        (from === "pending" &&
          to === "applying" &&
          proposal.expiresAt <= Date.now())
      )
        return false;
      records.set(key.id, { ...proposal, status: to });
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
          `SELECT payload, status, expires_at, continuation_started FROM agent_finance_actions
        WHERE id = ? AND resource = ? AND thread_id = ?`,
        )
        .bind(key.id, key.resource, key.threadId)
        .first<{
          payload: string;
          status: Status;
          expires_at: number;
          continuation_started: number;
        }>();
      return row
        ? {
            ...key,
            ...JSON.parse(row.payload),
            status: row.status,
            expiresAt: row.expires_at,
            continuationStarted: row.continuation_started === 1,
          }
        : null;
    },
    async transition(key, from, to) {
      const result = await db
        .prepare(
          `UPDATE agent_finance_actions SET status = ?
        WHERE id = ? AND resource = ? AND thread_id = ? AND status = ?
        AND (? = 0 OR expires_at > ?)`,
        )
        .bind(
          to,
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
  let profiles;
  try {
    profiles = await mcp.financePermissionProfiles(session);
  } catch {
    throw new AgentError(
      502,
      "PERMISSION_UNAVAILABLE",
      "Izin simpan belum dapat diperiksa. Coba kembali.",
    );
  }
  const permissions = permissionIndex(profiles);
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
      } catch {
        throw new AgentError(
          422,
          "CHANGE_PREVIEW_UNAVAILABLE",
          "Usulan belum bisa disiapkan. Periksa rekening, data tujuan, serta nilai yang akan diubah.",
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
        "Siapkan usulan tambah atau edit sesuai permintaan pengguna. Cari rekening, kategori dan transaksi terlebih dahulu untuk mendapatkan ID nyata. Hanya membuat pratinjau. Persetujuan dan penyimpanan mengikuti mode chat. Jangan klaim data sudah tersimpan sebelum ada konfirmasi sistem.",
      inputSchema: proposalInput,
      execute: (input, context) => {
        const prepare = context?.requestContext?.get("financeActions") as
          ReturnType<typeof createFinanceActionContext> | undefined;
        if (!prepare)
          throw new AgentError(
            503,
            "CHANGES_DISABLED",
            "Perubahan data belum tersedia pada sesi ini.",
          );
        const parsed = change.safeParse(input);
        if (!parsed.success)
          throw new AgentError(
            422,
            "CHANGE_INVALID",
            "Data usulan belum lengkap atau tidak sesuai dengan tindakan yang dipilih.",
          );
        return prepare(parsed.data);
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
    declined: "Usulan dibatalkan.",
    applying: "Perubahan sedang dikirim ke server.",
    unknown:
      "Hasil simpan belum dapat dipastikan. Periksa data di aplikasi sebelum mengajukan ulang.",
    expired: "Pratinjau kedaluwarsa atau data berubah. Minta pratinjau baru.",
  };
  return Response.json(
    {
      status,
      ...(messages[status] ? { message: messages[status] } : {}),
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
  try {
    const result = await mcp.applyPreparedFinanceChange(context, preview);
    if (!result?.error && result?.success !== false && result?.ok !== false)
      status = "applied";
  } catch {
    // A timeout does not tell us whether the backend committed the change.
  }
  await actions.transition(key, "applying", status);
  return statusResponse(await read());
}
