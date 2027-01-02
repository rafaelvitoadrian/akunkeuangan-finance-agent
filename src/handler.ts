import { RequestContext } from "@mastra/core/request-context";
import { handleChatStream } from "@mastra/ai-sdk";
import { toAISdkMessages } from "@mastra/ai-sdk/ui";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
} from "ai";
import { z } from "zod";
import { AgentError, errorResponse } from "./errors.js";
import {
  allowedTarget,
  boundedJson,
  checkOrigin,
  corsHeaders,
} from "./security.js";
import type { AgentEnv } from "./security.js";
import { verifySession } from "./financial-tracker.js";
import { createMcpFinanceClient } from "./mcp-finance.js";
import {
  createFinanceActionContext,
  handleFinanceAction,
  type FinanceActionStore,
} from "./finance-actions.js";
import {
  conversationMarkdown,
  loadOwnedConversation,
  memoryMessageLimit,
  messageText,
  redactSessionText,
  saveConversationMessage,
  scopedMessageId,
} from "./conversation-memory.js";
import { allAccountsRequested } from "./account-scope.js";
import {
  assertChatAllowed,
  readPermissions,
  type Permissions,
} from "./access.js";
import { quickEntry } from "./quick-entry.js";
import type { ResolveIdentity } from "./identity.js";
import type { ModelHealth } from "./health.js";
import { positiveSetting } from "./config.js";
import type { FinanceRuntime } from "./runtime.js";
import { agentEvent, diagnose } from "./diagnostics.js";
import { record, watchRequest, type RequestWatch } from "./telemetry.js";
import {
  claimTaskContinuation,
  verifiedActionContext,
} from "./task-continuation.js";
import type { AttachmentStore } from "./attachment-store.js";
import { publicAttachment } from "./attachment-store.js";
import {
  AGENT_REQUEST_TIMEOUT_MS,
  approvalMode,
} from "../vendor/src/utils/agent-policy.js";
import {
  handleAttachment,
  ownedAttachment,
  type ImageReader,
} from "./attachments.js";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const input = z
  .object({
    threadId: z.string().uuid(),
    messages: z.array(z.any()).max(80).default([]),
    continuationProposalId: z.string().uuid().optional(),
    attachmentId: z.string().uuid().optional(),
    id: z.string().max(200).optional(),
    trigger: z.enum(["submit-message", "regenerate-message"]).optional(),
    messageId: z.string().max(200).optional(),
  })
  .strict();
type Dependencies = {
  runtime: () => Promise<FinanceRuntime>;
  rateLimit: (resource: string) => Promise<void>;
  /** Counts one message towards the user's limit for today. */
  dailyLimit?: (resource: string) => Promise<void>;
  health?: (probe: () => Promise<void>) => Promise<ModelHealth>;
  identity?: ResolveIdentity;
  permissions?: typeof readPermissions;
  verify?: typeof verifySession;
  client?: typeof createMcpFinanceClient;
  stream?: typeof handleChatStream;
  actions?: FinanceActionStore;
  attachments?: AttachmentStore;
  readImage?: ImageReader;
  /** Lets background work outlive the response, where the platform needs that. */
  waitUntil?: (work: Promise<unknown>) => void;
};

const HEALTH_TIMEOUT_MS = 45_000;

export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
};

export function createAgentHandler(env: AgentEnv, dependencies: Dependencies) {
  const handle = async (
    request: Request,
    traceId: string,
    watch: RequestWatch,
  ): Promise<Response> => {
    const diagnostics = env.AGENT_DIAGNOSTICS === "true";
    let phase = "origin";
    agentEvent(diagnostics, traceId, "request.started", phase);
    try {
      checkOrigin(request, env);
      const path = new URL(request.url).pathname.replace(
        /^\/__akun\/agent/,
        "",
      );
      const enabled = String(env.AGENT_ENABLED) === "true";
      if (path === "/config" && request.method === "GET")
        return json({
          enabled,
          readOnly: !dependencies.actions,
          version: "stage-2",
          dataProvider: "ifintrack-mcp",
        });
      if (!enabled)
        throw new AgentError(
          503,
          "AGENT_DISABLED",
          "Asisten baru belum diaktifkan. Gunakan chat lama.",
        );
      if (request.method === "OPTIONS")
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers":
              "Authorization, Content-Type, X-Akun-Target, X-File-Name",
            "Access-Control-Max-Age": "600",
          },
        });
      if (path === "/health" && request.method === "GET" && dependencies.health) {
        phase = "health";
        const runtime = await dependencies.runtime();
        await runtime.ready;
        const model = await dependencies.health(() =>
          runtime.probeModel(AbortSignal.timeout(HEALTH_TIMEOUT_MS)),
        );
        // Public, so it says no more than this; the reason is in the server log.
        return json(
          { status: model.ok === false ? "DOWN" : "UP" },
          model.ok === false ? 503 : 200,
        );
      }
      phase = "session";
      const bearer = request.headers.get("Authorization") || "";
      if (!/^Bearer\s+\S+$/i.test(bearer) || bearer.length > 8192)
        throw new AgentError(
          401,
          "LOGIN_REQUIRED",
          "Silakan login untuk menggunakan asisten.",
        );
      phase = "backend.allowlist";
      const target = allowedTarget(request.headers.get("x-akun-target"), env);
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(AGENT_REQUEST_TIMEOUT_MS),
      ]);
      phase = "session.verify";
      const token = bearer.replace(/^Bearer\s+/i, "");
      const reading = (dependencies.permissions || readPermissions)(
        { target, token },
        signal,
      );
      // Reported below, after the session itself has been checked.
      reading.catch(() => {});
      const session = await (dependencies.verify || verifySession)(
        target,
        token,
        signal,
      );
      if (dependencies.identity)
        session.resource = await dependencies.identity(session);
      phase = "permission";
      const permissions: Permissions = await reading;
      // Someone who lost access may still delete their own conversations.
      if (request.method !== "DELETE")
        assertChatAllowed(permissions, request.method);
      phase = "rate-limit";
      if (["POST", "PATCH", "DELETE"].includes(request.method))
        await dependencies.rateLimit(session.resource);
      phase = "storage.init";
      const runtime = await dependencies.runtime();
      await runtime.ready;
      const { memory } = runtime;
      phase = "thread";
      if (path === "/threads" && request.method === "GET") {
        const result = await memory.listThreads({
          filter: { resourceId: session.resource },
          page: 0,
          perPage: 20,
          orderBy: { field: "updatedAt", direction: "DESC" },
        });
        return json({
          threads: result.threads.map((thread) => ({
            id: thread.id,
            title: thread.title,
            updatedAt: thread.updatedAt,
            approvalMode: approvalMode(thread.metadata?.approvalMode),
          })),
        });
      }
      if (path === "/threads" && request.method === "POST") {
        // The server alone chooses both resource and thread ID.
        const thread = await memory.createThread({
          threadId: crypto.randomUUID(),
          resourceId: session.resource,
          title: "Percakapan keuangan",
          metadata: { approvalMode: "ask" },
        });
        return json(
          { threadId: thread.id, title: thread.title, approvalMode: "ask" },
          201,
        );
      }
      const history = path.match(/^\/threads\/([a-f0-9-]{36})$/i);
      const assertThread = async (threadId: string) => {
        const thread = await memory.getThreadById({ threadId });
        if (!thread || thread.resourceId !== session.resource)
          throw new AgentError(
            404,
            "THREAD_NOT_FOUND",
            "Percakapan tidak ditemukan pada sesi ini.",
          );
        return thread;
      };
      if (history && request.method === "PATCH") {
        const thread = await assertThread(history[1]);
        const parsed = z
          .object({
            title: z.string().trim().min(1).max(120).optional(),
            approvalMode: z.enum(["ask", "auto", "full"]).optional(),
          })
          .strict()
          .refine((value) => Object.keys(value).length > 0)
          .safeParse(await boundedJson(request));
        if (!parsed.success)
          throw new AgentError(
            400,
            "INVALID_THREAD",
            "Isi nama chat 1–120 karakter dan pilih mode persetujuan yang valid.",
          );
        const next = await memory.updateThread({
          id: thread.id,
          ...(parsed.data.title !== undefined
            ? { title: parsed.data.title }
            : {}),
          metadata: {
            ...thread.metadata,
            ...(parsed.data.title !== undefined ? { titlePinned: true } : {}),
            ...(parsed.data.approvalMode !== undefined
              ? { approvalMode: parsed.data.approvalMode }
              : {}),
          },
        });
        return json({
          id: next.id,
          title: next.title,
          approvalMode: approvalMode(next.metadata?.approvalMode),
        });
      }
      if (history && request.method === "DELETE") {
        await assertThread(history[1]);
        await dependencies.actions?.deleteThread(session.resource, history[1]);
        await dependencies.attachments?.deleteThread(
          session.resource,
          history[1],
        );
        await memory.deleteThread(history[1]);
        return new Response(null, {
          status: 204,
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (history && request.method === "GET") {
        const thread = await assertThread(history[1]);
        const chronological = await loadOwnedConversation(
          memory,
          history[1],
          session.resource,
          80,
        );
        return json({
          title: thread.title,
          approvalMode: approvalMode(thread.metadata?.approvalMode),
          messages: toAISdkMessages(
            chronological.filter(
              (message) => !message.id.startsWith("continuation-"),
            ),
            { version: "v7" },
          ),
        });
      }
      const action = path.match(
        /^\/threads\/([a-f0-9-]{36})\/actions\/([a-f0-9-]{36})$/i,
      );
      const attachmentRoute = path.match(
        /^\/threads\/([a-f0-9-]{36})\/attachments(?:\/([a-f0-9-]{36})\/pages\/([1-9]|10))?$/i,
      );
      const discardRoute = path.match(
        /^\/threads\/([a-f0-9-]{36})\/attachments\/([a-f0-9-]{36})$/i,
      );
      if (
        discardRoute &&
        dependencies.attachments &&
        request.method === "DELETE"
      ) {
        await assertThread(discardRoute[1]);
        await dependencies.attachments.discard({
          id: discardRoute[2],
          resource: session.resource,
          threadId: discardRoute[1],
        });
        return new Response(null, {
          status: 204,
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (
        attachmentRoute &&
        dependencies.attachments &&
        request.method === "POST"
      ) {
        await assertThread(attachmentRoute[1]);
        await dependencies.dailyLimit?.(session.resource);
        phase = "attachment.process";
        return await handleAttachment({
          request,
          env,
          store: dependencies.attachments,
          resource: session.resource,
          threadId: attachmentRoute[1],
          token: session.token,
          signal,
          readImage: dependencies.readImage || runtime.readImage,
          id: attachmentRoute[2],
          pageNumber: attachmentRoute[3]
            ? Number(attachmentRoute[3])
            : undefined,
        });
      }
      if (
        action &&
        dependencies.actions &&
        ["GET", "POST"].includes(request.method)
      ) {
        const thread = await assertThread(action[1]);
        phase = "finance.action";
        return await handleFinanceAction({
          request,
          session,
          threadId: action[1],
          proposalId: action[2],
          signal,
          actions: dependencies.actions,
          approvalMode: approvalMode(thread.metadata?.approvalMode),
        });
      }
      if (path === "/quick-entry" && request.method === "POST") {
        phase = "quick-entry";
        return json(
          await quickEntry({
            request,
            permissions,
            client: (dependencies.client || createMcpFinanceClient)(
              session,
              signal,
              { permissions },
            ),
            ask: runtime.ask,
            count: async () => dependencies.dailyLimit?.(session.resource),
            timezone: env.AGENT_TIMEZONE || "Asia/Jakarta",
            signal,
          }),
        );
      }
      if (path !== "/chat" || request.method !== "POST")
        throw new AgentError(404, "NOT_FOUND", "Endpoint tidak ditemukan.");
      const parsed = input.safeParse(await boundedJson(request));
      if (!parsed.success)
        throw new AgentError(400, "INVALID_INPUT", "Format pesan tidak valid.");
      const body = parsed.data;
      const thread = await assertThread(body.threadId);
      const documents = dependencies.attachments
        ? {
            store: dependencies.attachments,
            resource: session.resource,
            threadId: body.threadId,
          }
        : undefined;
      if (body.attachmentId && !documents)
        throw new AgentError(
          503,
          "ATTACHMENT_UNAVAILABLE",
          "Lampiran belum diaktifkan pada server ini.",
        );
      const attached =
        body.attachmentId && documents
          ? publicAttachment(
              await ownedAttachment(documents, body.attachmentId),
            )
          : undefined;
      const historyMessages = await loadOwnedConversation(
        memory,
        body.threadId,
        session.resource,
        memoryMessageLimit + 8,
      );
      phase = "daily-limit";
      await dependencies.dailyLimit?.(session.resource);
      // Never accept client system messages, tool outputs, memory/resource IDs or
      // execution options. History comes only from this verified server thread.
      const continuation = body.continuationProposalId
        ? await claimTaskContinuation(
            historyMessages,
            dependencies.actions,
            session.resource,
            body.threadId,
            body.continuationProposalId,
            approvalMode(thread.metadata?.approvalMode) !== "ask",
          )
        : null;
      const lastUser =
        continuation ||
        [...body.messages]
          .reverse()
          .find((message) => message?.role === "user");
      if (
        !lastUser ||
        !Array.isArray(lastUser.parts) ||
        lastUser.parts.length !== 1 ||
        lastUser.parts[0]?.type !== "text"
      )
        throw new AgentError(
          400,
          "INVALID_INPUT",
          "Kirim satu pesan teks tanpa lampiran.",
        );
      const rawText =
        typeof lastUser.parts[0].text === "string"
          ? lastUser.parts[0].text.trim()
          : "";
      if (!rawText || rawText.length > (continuation ? 8_000 : 2000))
        throw new AgentError(
          400,
          "INVALID_INPUT",
          "Pesan harus berisi 1–2000 karakter.",
        );
      const text = redactSessionText(rawText, session.token);
      phase = "memory.markdown";
      const lastTurn = historyMessages.findLastIndex(
        (message) => message.role === "user",
      );
      const savedUser = historyMessages[lastTurn];
      let inputId =
        continuation?.id || (await scopedMessageId(body.threadId, lastUser.id));
      const rerun =
        body.trigger === "regenerate-message" &&
        savedUser &&
        (!lastUser.id ||
          savedUser.id === lastUser.id ||
          savedUser.id === inputId) &&
        redactSessionText(messageText(savedUser), session.token) === text;
      if (rerun) inputId = savedUser.id;
      else if (
        historyMessages.some(
          (message) => message.id === inputId || message.id === lastUser.id,
        )
      )
        throw new AgentError(
          409,
          "TURN_ALREADY_STORED",
          "Pesan ini sudah tersimpan. Muat ulang riwayat sebelum mencoba lagi.",
        );
      if (
        rerun &&
        (savedUser.content.metadata?.attachment as { id?: string } | undefined)
          ?.id !== attached?.id
      )
        throw new AgentError(
          409,
          "ATTACHMENT_CHANGED",
          "Lampiran berubah. Kirim pesan baru untuk memakai lampiran lain.",
        );
      const replacedIds = rerun
        ? historyMessages
            .slice(lastTurn + 1)
            .filter((message) => message.role === "assistant")
            .map((message) => message.id)
        : [];
      const historyMarkdown =
        conversationMarkdown(
          rerun ? historyMessages.slice(0, lastTurn) : historyMessages,
          session.token,
        ) +
        "\n\n" +
        (await verifiedActionContext(
          historyMessages,
          dependencies.actions,
          session.resource,
          body.threadId,
        ));
      const incoming: UIMessage = {
        id: inputId,
        role: "user",
        ...(continuation
          ? { metadata: continuation.metadata }
          : attached
            ? { metadata: { attachment: attached } }
            : {}),
        parts: [{ type: "text", text }],
      };
      if (
        attached &&
        documents &&
        !(await documents.store.link({
          id: attached.id,
          resource: session.resource,
          threadId: body.threadId,
        }))
      )
        throw new AgentError(
          409,
          "ATTACHMENT_REMOVED",
          "Lampiran sudah dilepas. Unggah kembali sebelum mengirim.",
        );
      if (!rerun)
        await saveConversationMessage(
          memory,
          body.threadId,
          session.resource,
          incoming,
        );
      const client = (dependencies.client || createMcpFinanceClient)(
        session,
        signal,
        {
          permissions,
          accountLimit:
            positiveSetting(env.AGENT_MAX_ACCOUNTS, 0) || undefined,
        },
      );
      const requestContext = new RequestContext<any>();
      requestContext.set("financeClient", client);
      requestContext.set("now", new Date());
      requestContext.set("timezone", env.AGENT_TIMEZONE || "Asia/Jakarta");
      requestContext.set("historyMarkdown", historyMarkdown);
      if (documents) requestContext.set("documents", documents);
      if (attached)
        requestContext.set("currentDocument", {
          id: attached.id,
          name: attached.name,
          pages: attached.pages,
        });
      requestContext.set(
        "allowAllAccounts",
        allAccountsRequested(
          text,
          rerun ? historyMessages.slice(0, lastTurn) : historyMessages,
        ),
      );
      requestContext.set("financeDiscovery", {
        accountIds: new Set<number>(),
      });
      if (dependencies.actions && !continuation?.limitReached)
        requestContext.set(
          "financeActions",
          createFinanceActionContext(
            dependencies.actions,
            session,
            body.threadId,
            signal,
          ),
        );
      // Credentials exist in the client closure only, never serializable inputs,
      // prompt data, history, traces or tool results.
      phase = "provider.stream";
      agentEvent(diagnostics, traceId, "stream.started", phase);
      const stream = await (dependencies.stream || handleChatStream)({
        mastra: runtime.mastra,
        agentId: "finance-assistant",
        version: "v7",
        params: {
          messages: [incoming],
          requestContext,
          maxSteps: 8,
          abortSignal: signal,
        },
        sendReasoning: false,
        includeSubAgentMetadata: false,
        onError: (error: unknown) => {
          if (signal.aborted) error = signal.reason;
          const details = diagnose(error);
          agentEvent(
            diagnostics,
            traceId,
            "stream.failed",
            "provider-or-tool",
            error,
          );
          watch.failed("provider-or-tool", error);
          const message =
            details.known?.message ||
            (details.code === "AGENT_TIMEOUT"
              ? "Analisis mencapai batas waktu 5 menit. Coba lagi atau persempit periode/rekening."
              : details.code === "PROVIDER_MODEL_NOT_ALLOWED"
                ? "Model AI belum diizinkan untuk API key layanan ini. Pengelola perlu memeriksa konfigurasi model."
                : details.code === "PROVIDER_AUTH"
                  ? "Kredensial provider AI belum diterima. Hubungi pengelola layanan."
                  : details.code === "PROVIDER_QUOTA_OR_RATE_LIMIT"
                    ? "Kuota atau batas permintaan provider AI tercapai. Coba lagi nanti atau hubungi pengelola."
                    : details.code === "PROVIDER_UNAVAILABLE"
                      ? "Layanan model AI sedang terganggu, jadi Tebby belum bisa menjawab. Akun dan data Anda aman. Coba lagi beberapa menit lagi."
                      : "Tebby belum berhasil menyelesaikan jawaban. Coba kirim lagi; tidak ada data yang diubah.");
          return `${message} Referensi: ${traceId}`;
        },
      });
      const answerId = `assistant-${inputId}`;
      let didFinish = false;
      let didFail = false;
      const recordedStream = createUIMessageStream({
        generateId: () => answerId,
        execute: ({ writer }) =>
          writer.merge(
            stream.pipeThrough(
              new TransformStream({
                transform(chunk, controller) {
                  if (chunk.type === "finish") didFinish = true;
                  if (chunk.type === "error" || chunk.type === "abort")
                    didFail = true;
                  if (
                    chunk.type === "abort" &&
                    signal.reason?.name === "TimeoutError"
                  ) {
                    watch.failed("provider-or-tool", signal.reason);
                    controller.enqueue({
                      type: "error",
                      errorText: `Analisis mencapai batas waktu 5 menit. Coba lagi atau persempit periode/rekening. Referensi: ${traceId}`,
                    });
                    return;
                  }
                  controller.enqueue(
                    chunk.type === "start"
                      ? { ...chunk, messageId: answerId }
                      : chunk,
                  );
                },
              }),
            ),
          ),
        onEnd: async ({
          responseMessage,
          isAborted,
          isCancelled,
          finishReason,
        }) => {
          if (
            !didFinish ||
            didFail ||
            isAborted ||
            isCancelled ||
            signal.aborted ||
            finishReason === "error" ||
            !responseMessage.parts.length
          )
            return;
          try {
            await saveConversationMessage(
              memory,
              body.threadId,
              session.resource,
              responseMessage,
            );
            const stale = replacedIds.filter((id) => id !== responseMessage.id);
            if (stale.length) await memory.deleteMessages(stale);
          } catch (error) {
            agentEvent(
              diagnostics,
              traceId,
              "memory.save_failed",
              "memory.markdown",
              error,
            );
            record("memory.save_failed", { trace_id: traceId }, "ERROR");
          }
        },
      });
      return createUIMessageStreamResponse({
        stream: recordedStream,
        headers: {
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
          "X-Agent-Trace-Id": traceId,
        },
      });
    } catch (error) {
      agentEvent(diagnostics, traceId, "request.failed", phase, error);
      watch.failed(phase, error);
      return errorResponse(error, traceId);
    }
  };
  return async (request: Request): Promise<Response> => {
    const traceId = crypto.randomUUID();
    const watch = watchRequest(request, traceId, dependencies.waitUntil);
    const response = watch.finish(await handle(request, traceId, watch));
    const cors = corsHeaders(request, env);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...cors }))
      headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  };
}
