import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LibSQLStore } from "@mastra/libsql";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { createRuntime, instructions } from "../src/runtime.js";
import { createAgentHandler } from "../src/handler.js";
import { localFinanceActions } from "../src/finance-actions.js";
import { localAttachments } from "../src/attachment-store.js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { localRateLimiter } from "../src/security.js";
import { AgentError } from "../src/errors.js";
import type { FinanceClient } from "../src/financial-tracker.js";

process.env.MASTRA_TELEMETRY_DISABLED = "true";
const env = {
  AGENT_ENABLED: "true",
  AGENT_ALLOWED_BACKENDS: "https://backend.invalid",
  AGENT_TIMEZONE: "Asia/Jakarta",
};
const token = "test-bearer-never-prompt";
const client: FinanceClient = {
  accounts: async () => [{ id: 1, name: "Utama" }],
  categories: async () => [],
  transactions: async () => [
    {
      id: 1,
      idAkunKeuangan: 1,
      nominal: "1250.55",
      jenis: 2,
      transactionDate: "2026-09-03T10:00:00",
      name: "Makan",
    },
  ],
};
function request(
  path: string,
  method = "GET",
  body?: unknown,
  credential = token,
) {
  return new Request(`https://app.invalid/__akun/agent${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${credential}`,
      "x-akun-target": "https://backend.invalid",
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

async function fixture(
  t: any,
  toolCall: boolean | "write" = false,
  overrides: Partial<Parameters<typeof createAgentHandler>[1]> = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "akun-agent-test-"));
  const storage = new LibSQLStore({
    id: crypto.randomUUID(),
    url: `file:${directory.replaceAll("\\", "/")}/memory.db`,
  });
  let calls = 0;
  let accountReads = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const step = toolCall ? calls++ : Infinity;
      const write = toolCall === "write";
      const invokeTool = step < (write ? 1 : 2);
      const tool = write
        ? {
            name: "prepare_finance_change",
            input: {
              tool: "create_account",
              arguments: { name: "Dompet uji", accountType: 1 },
            },
          }
        : step
          ? {
              name: "get_spending_summary",
              input: { from: "2026-09-01", to: "2026-09-30", accountId: 1 },
            }
          : { name: "find_accounts", input: { query: "Utama" } };
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start", warnings: [] },
            ...(invokeTool
              ? [
                  {
                    type: "tool-call",
                    toolCallId: step ? "summary-test" : "account-test",
                    toolName: tool.name,
                    input: JSON.stringify(tool.input),
                  },
                ]
              : [
                  { type: "text-start", id: "text-1" },
                  {
                    type: "text-delta",
                    id: "text-1",
                    delta: write
                      ? "Pratinjau tersedia."
                      : "Pengeluaran September 2026 Rp1.250,55.",
                  },
                  { type: "text-end", id: "text-1" },
                ]),
            {
              type: "finish",
              usage,
              finishReason: {
                unified: invokeTool ? "tool-calls" : "stop",
                raw: undefined,
              },
            },
          ] as any,
        }),
      };
    },
  });
  const runtime = createRuntime(
    storage,
    { baseURL: "", apiKey: "llm-secret-never-prompt", model: "mock" },
    model,
  );
  await runtime.ready;
  const handler = createAgentHandler(env, {
    runtime: async () => runtime,
    rateLimit: localRateLimiter(),
    ...(toolCall === "write" ? { actions: localFinanceActions() } : {}),
    attachments: localAttachments(),
    readImage: async () => "Struk uji Rp45.000",
    verify: async (target, credential) => ({
      target,
      token: credential,
      principal: credential,
      resource: credential === token ? "resource-a" : "resource-b",
    }),
    permissions: async () => ({ "ai chatbot": 2 }),
    client: () => ({
      ...client,
      accounts: () => {
        accountReads++;
        return client.accounts();
      },
    }),
    ...overrides,
  });
  t.after(async () => {
    await runtime.memory.settled();
    await storage.close();
    const resolved = resolve(directory);
    assert(
      resolved.startsWith(resolve(tmpdir())) &&
        resolved.includes("akun-agent-test-"),
    );
    // Native SQLite can retain Windows handles until process exit. Best-effort
    // cleanup only inside this verified test-created temporary directory.
    await rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 30,
    }).catch((error) => {
      if (!["EBUSY", "EPERM"].includes(error.code)) throw error;
    });
  });
  return {
    handler,
    runtime,
    model,
    directory,
    accountReads: () => accountReads,
  };
}

test("auth 401, strict origins, and disabled flags reject before creating memory", async () => {
  const handler = createAgentHandler(env, {
    runtime: async () => {
      throw new Error("must not open");
    },
    rateLimit: localRateLimiter(),
  });
  assert.equal(
    (
      await handler(
        new Request("https://app.invalid/__akun/agent/chat", {
          method: "POST",
        }),
      )
    ).status,
    401,
  );
  const forbidden = new Request(request("/threads"), {
    headers: { Origin: "https://evil.invalid" },
  });
  assert.equal((await handler(forbidden)).status, 403);
  assert.equal(
    (
      await createAgentHandler(
        { ...env, AGENT_ENABLED: "false" },
        {
          runtime: async () => {
            throw new Error();
          },
          rateLimit: localRateLimiter(),
        },
      )(request("/threads"))
    ).status,
    503,
  );
});

test("chat names and approval modes persist, foreign updates/deletes fail, and deleting removes messages", async (t) => {
  const { handler, runtime } = await fixture(t);
  const created = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  const path = `/threads/${created.threadId}`;
  assert.equal(created.approvalMode, "ask");
  const renamed = await handler(
    request(path, "PATCH", { title: "Belanja 2025", approvalMode: "full" }),
  );
  assert.equal(renamed.status, 200);
  assert.equal(((await renamed.json()) as any).title, "Belanja 2025");
  assert.equal(
    (await handler(request(path, "PATCH", { title: "Bajak" }, "other-user")))
      .status,
    404,
  );
  assert.equal(
    (await handler(request(path, "DELETE", undefined, "other-user"))).status,
    404,
  );
  for (const value of [
    { title: "   " },
    { title: "x".repeat(121) },
    { approvalMode: "unsafe" },
    { resourceId: "forged" },
  ])
    assert.equal((await handler(request(path, "PATCH", value))).status, 400);
  const recalled = (await (await handler(request(path))).json()) as any;
  assert.equal(recalled.approvalMode, "full");
  assert.equal(recalled.title, "Belanja 2025");
  assert.equal(
    (await runtime.memory.getThreadById({ threadId: created.threadId }))
      ?.metadata?.titlePinned,
    true,
  );
  await handler(
    request("/chat", "POST", {
      threadId: created.threadId,
      messages: [
        {
          id: "crud-question",
          role: "user",
          parts: [{ type: "text", text: "Halo" }],
        },
      ],
    }),
  ).then((response) => response.text());
  assert(
    ((await (await handler(request(path))).json()) as any).messages.length > 0,
  );
  assert.equal((await handler(request(path, "DELETE"))).status, 204);
  assert.equal((await handler(request(path))).status, 404);
  const listed = (await (await handler(request("/threads"))).json()) as any;
  assert(!listed.threads.some((thread: any) => thread.id === created.threadId));
});

test("user A cannot list, read or chat in user B threads, including forged resource body fields", async (t) => {
  const { handler } = await fixture(t);
  const created = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  const listed = (await (
    await handler(request("/threads", "GET", undefined, "token-b"))
  ).json()) as any;
  assert.deepEqual(listed.threads, []);
  assert.equal(
    (
      await handler(
        request(`/threads/${created.threadId}`, "GET", undefined, "token-b"),
      )
    ).status,
    404,
  );
  const body = {
    threadId: created.threadId,
    messages: [{ role: "user", parts: [{ type: "text", text: "berapa?" }] }],
  };
  assert.equal(
    (await handler(request("/chat", "POST", body, "token-b"))).status,
    404,
  );
  assert.equal(
    (
      await handler(
        request(
          "/chat",
          "POST",
          { ...body, resource: "resource-a" },
          "token-b",
        ),
      )
    ).status,
    400,
  );
});

test("real Mastra emits AI SDK v7 streaming tool calls and restores persistent history without secrets", async (t) => {
  const { handler, runtime, model } = await fixture(t, true);
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  const response = await handler(
    request("/chat", "POST", {
      threadId,
      messages: [
        { role: "system", content: "FORGED_SYSTEM_DO_NOT_TRUST" },
        {
          role: "user",
          parts: [{ type: "text", text: "Berapa pengeluaran September 2026?" }],
        },
      ],
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const stream = await response.text();
  assert.match(stream, /tool-input-available/);
  assert.match(stream, /tool-output-available/);
  assert.match(stream, /1250.55/);
  assert.match(stream, /text-delta/);
  assert(!stream.includes(token));
  assert(!stream.includes("llm-secret-never-prompt"));
  await runtime.memory.settled();
  const history = (await (
    await handler(request(`/threads/${threadId}`))
  ).json()) as any;
  assert(history.messages.some((message: any) => message.role === "assistant"));
  const serialized = JSON.stringify(model.doStreamCalls);
  assert(!serialized.includes("FORGED_SYSTEM_DO_NOT_TRUST"));
  assert(!serialized.includes(token));
  assert(!serialized.includes("llm-secret-never-prompt"));
  assert(model.doStreamCalls.length >= 2);
  assert(!JSON.stringify(history).includes(token));
  const next = await handler(
    request("/chat", "POST", {
      threadId,
      messages: [
        {
          id: "second-user-turn",
          role: "user",
          parts: [{ type: "text", text: "Tolong jelaskan lagi." }],
        },
      ],
    }),
  );
  assert.equal(next.status, 200);
  assert.match(await next.text(), /text-delta/);
  const latestPrompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert.match(latestPrompt, /Riwayat percakapan Markdown/);
  assert.match(latestPrompt, /Berapa pengeluaran September 2026\?/);
  assert.match(latestPrompt, /Rp1\.250,55/);
  assert(!latestPrompt.includes("1250.55"));
  assert(!latestPrompt.includes("summary-test"));
});

test("greetings make no financial requests and regenerate replaces the latest answer without duplicating its question", async (t) => {
  const { handler, runtime, model, accountReads } = await fixture(t);
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as { threadId: string };
  const message = {
    id: "browser-question-id",
    role: "user",
    parts: [{ type: "text", text: "Halo, apa kabar?" }],
  };
  const send = async (trigger: string) => {
    const response = await handler(
      request("/chat", "POST", { threadId, messages: [message], trigger }),
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /text-delta/);
    await runtime.memory.settled();
  };
  await send("submit-message");
  await send("regenerate-message");
  assert.equal(accountReads(), 0);
  const history = (await (
    await handler(request(`/threads/${threadId}`))
  ).json()) as { messages: { role: string }[] };
  assert.deepEqual(
    history.messages.map(({ role }) => role),
    ["user", "assistant"],
  );
  const replayPrompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert(!replayPrompt.includes("Rp1.250,55"));
  assert.equal(replayPrompt.split("Halo, apa kabar?").length, 2);
});

test("Mastra streams and restores a pending write proposal on its owning thread", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const methods: string[] = [];
  globalThis.fetch = async (url, options) => {
    const target = new URL(String(url));
    assert.equal(target.host, "backend.invalid");
    assert.equal(
      new Headers(options?.headers).get("Authorization"),
      `Bearer ${token}`,
    );
    methods.push(options?.method || "GET");
    if (target.pathname.endsWith("fetchAuthorizedPermissionProfiles"))
      return Response.json({
        data: [
          {
            userRoles: [
              {
                userRoleFunctions: ["AI Chatbot", "AkunKeuangan"].map(
                  (functionName) => ({
                    function: { functionName },
                    accessLevel: { accessLevelName: "Initiate" },
                  }),
                ),
              },
            ],
          },
        ],
      });
    if (target.pathname.endsWith("/akunkeuangan"))
      return Response.json({ data: [] });
    assert.fail(`Unexpected ${target.pathname}`);
  };
  const { handler, model } = await fixture(t, "write");
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as { threadId: string };
  const response = await handler(
    request("/chat", "POST", {
      threadId,
      messages: [
        {
          role: "user",
          parts: [{ type: "text", text: "Buat rekening Dompet uji" }],
        },
      ],
    }),
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /tool-output-available/);
  const preview = body.match(/"proposalId":"([a-f0-9-]{36})"/i);
  assert(preview);
  const history = await (await handler(request(`/threads/${threadId}`))).text();
  assert.match(history, /tool-prepare_finance_change/);
  assert(history.includes(preview[1]));
  assert(!history.includes(token));
  const statusUrl = `/threads/${threadId}/actions/${preview[1]}`;
  const status = await handler(request(statusUrl));
  assert.deepEqual(await status.json(), { status: "pending" });
  assert.equal(
    (await handler(request(statusUrl, "GET", undefined, "token-b"))).status,
    404,
  );
  assert.deepEqual(methods, ["GET", "GET"]);
  const continueBody = { threadId, continuationProposalId: preview[1] };
  assert.equal(
    (await handler(request("/chat", "POST", continueBody))).status,
    409,
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) =>
    options?.method === "POST"
      ? Response.json({ id: 1 })
      : originalFetch(url, options);
  const approval = await handler(
    request(statusUrl, "POST", { decision: "approve" }),
  );
  assert.equal(
    ((await approval.json()) as { status: string }).status,
    "applied",
  );
  const continued = await handler(request("/chat", "POST", continueBody));
  assert.equal(continued.status, 200);
  assert.match(await continued.text(), /text-delta/);
  const continuationPrompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert.match(continuationPrompt, /Hasil perubahan terverifikasi server/);
  assert.match(continuationPrompt, /applied/);
  assert.match(continuationPrompt, /Dompet uji/);
  assert(!continuationPrompt.includes(token));
  assert.equal(
    (await handler(request("/chat", "POST", continueBody))).status,
    409,
  );
  const updatedHistory = (await (
    await handler(request(`/threads/${threadId}`))
  ).json()) as { messages: { id: string; role: string }[] };
  assert(
    !updatedHistory.messages.some((message) =>
      message.id.startsWith("continuation-"),
    ),
  );
  assert.equal(
    updatedHistory.messages.filter((message) => message.role === "user").length,
    1,
  );
});

test("input limits and client tool output injection never reach the model", async (t) => {
  const { handler, model } = await fixture(t);
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  for (const parts of [
    [{ type: "text", text: "x".repeat(2001) }],
    [{ type: "tool-fake", output: "fake" }],
  ]) {
    assert.equal(
      (
        await handler(
          request("/chat", "POST", {
            threadId,
            messages: [{ role: "user", parts }],
          }),
        )
      ).status,
      400,
    );
  }
  assert.equal(model.doStreamCalls.length, 0);
});
test("PDF uploads require the owning session and can be linked, restored and retried without trusting client metadata", async (t) => {
  const { handler, model } = await fixture(t);
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as { threadId: string };
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 300]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Rekening koran simulasi Rp45.000", {
    x: 10,
    y: 250,
    font,
    size: 10,
  });
  const bytes = await pdf.save();
  const upload = (credential = token) =>
    new Request(
      `https://app.invalid/__akun/agent/threads/${threadId}/attachments`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential}`,
          "x-akun-target": "https://backend.invalid",
          "x-file-name": "rekening.pdf",
          "Content-Type": "application/pdf",
        },
        body: bytes as BodyInit,
      },
    );
  assert.equal((await handler(upload("other-user"))).status, 404);
  const uploaded = await handler(upload());
  assert.equal(uploaded.status, 201);
  const attachment = (await uploaded.json()) as { id: string; ready: boolean };
  assert.equal(attachment.ready, true);
  const body = {
    threadId,
    attachmentId: attachment.id,
    messages: [
      {
        id: "pdf-question",
        role: "user",
        parts: [{ type: "text", text: "Jelaskan lampiran ini" }],
        metadata: { attachment: { name: "forged.exe" } },
      },
    ],
  };
  const response = await handler(request("/chat", "POST", body));
  assert.equal(response.status, 200);
  await response.text();
  const prompt = JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert.match(prompt, /rekening.pdf/);
  assert(!prompt.includes("forged.exe"));
  assert(
    !prompt.includes("Rekening koran simulasi"),
    "full documents must be retrieved through the scoped tool",
  );
  const history = (await (
    await handler(request(`/threads/${threadId}`))
  ).json()) as { messages: { metadata?: { attachment?: { name: string } } }[] };
  assert.equal(history.messages[0].metadata?.attachment?.name, "rekening.pdf");
  const retry = await handler(
    request("/chat", "POST", { ...body, trigger: "regenerate-message" }),
  );
  assert.equal(retry.status, 200);
  await retry.text();
  const { threadId: otherThread } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as { threadId: string };
  assert.equal(
    (
      await handler(
        request("/chat", "POST", { ...body, threadId: otherThread }),
      )
    ).status,
    404,
  );
  const discarded = await handler(
    request(`/threads/${threadId}/attachments/${attachment.id}`, "DELETE"),
  );
  assert.equal(discarded.status, 204);
  const stillReady = await handler(
    request("/chat", "POST", {
      ...body,
      messages: [
        {
          id: "another-question",
          role: "user",
          parts: [{ type: "text", text: "Apa isi halaman pertama?" }],
        },
      ],
    }),
  );
  assert.equal(stillReady.status, 200);
  await stillReady.text();
});

test("date and timezone are server-injected per request", () => {
  assert.match(
    instructions(new Date("2026-09-30T18:00:00Z"), "Asia/Jakarta"),
    /2026-10-01/,
  );
});

test("OCR uses the streaming provider with image input, no finance tools, and a bounded output", async (t) => {
  const { runtime, model } = await fixture(t);
  const text = await runtime.readImage(
    new Uint8Array([255, 216, 255, 217]),
    new AbortController().signal,
  );
  assert.match(text, /Pengeluaran/);
  const options = model.doStreamCalls.at(-1)!;
  const prompt = JSON.stringify(options.prompt);
  assert.match(prompt, /image/);
  assert(!prompt.includes(token));
  assert(!options.tools?.length);
  assert.equal(options.maxOutputTokens, 6000);
});

test("chat follows the AI Chatbot permission: View reads history, Initiate sends, anyone may delete", async (t) => {
  let level = 2;
  const { handler, model } = await fixture(t, false, {
    permissions: async () => ({ "ai chatbot": level }),
  });
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  const chat = () =>
    handler(
      request("/chat", "POST", {
        threadId,
        messages: [{ role: "user", parts: [{ type: "text", text: "Halo" }] }],
      }),
    );
  level = 1;
  assert.equal((await handler(request("/threads"))).status, 200);
  assert.equal((await chat()).status, 403);
  level = 0;
  const refused = await handler(request("/threads"));
  assert.equal(((await refused.json()) as any).code, "CHAT_FORBIDDEN");
  assert.equal(model.doStreamCalls.length, 0);
  assert.equal(
    (await handler(request(`/threads/${threadId}`, "DELETE"))).status,
    204,
  );
});

test("a used-up daily limit refuses the message before it is stored or sent to the model", async (t) => {
  let left = 1;
  const { handler, model } = await fixture(t, false, {
    dailyLimit: async () => {
      if (!left--) throw new AgentError(429, "DAILY_LIMIT", "Batas harian");
    },
  });
  const { threadId } = (await (
    await handler(request("/threads", "POST", {}))
  ).json()) as any;
  const chat = (id: string) =>
    handler(
      request("/chat", "POST", {
        threadId,
        messages: [{ id, role: "user", parts: [{ type: "text", text: id }] }],
      }),
    );
  assert.match(await (await chat("pertama")).text(), /text-delta/);
  assert.equal((await chat("kedua")).status, 429);
  assert.equal(model.doStreamCalls.length, 1);
  assert(
    !(await (await handler(request(`/threads/${threadId}`))).text()).includes(
      "kedua",
    ),
  );
});

test("the health check reports a failing model and stays public without leaking details", async (t) => {
  let failure: unknown;
  const { handler } = await fixture(t, false, {
    health: async (probe) => {
      failure = await probe().then(
        () => null,
        (error) => error,
      );
      return { ok: !failure, code: failure ? "PROVIDER_AUTH" : null, checkedAt: 1 };
    },
  });
  const health = () =>
    handler(new Request("https://app.invalid/__akun/agent/health"));
  const up = await health();
  assert.deepEqual(
    [up.status, ((await up.json()) as any).status],
    [200, "UP"],
  );
  const down = await createAgentHandler(env, {
    runtime: async () =>
      ({ ready: Promise.resolve(), probeModel: async () => { throw new Error("secret-key"); } }) as any,
    rateLimit: localRateLimiter(),
    health: async (probe) => {
      await assert.rejects(probe());
      return { ok: false, code: "PROVIDER_AUTH", checkedAt: 1 };
    },
  })(new Request("https://app.invalid/__akun/agent/health"));
  const body = await down.text();
  assert.equal(down.status, 503);
  assert.deepEqual(JSON.parse(body), { status: "DOWN" });
  assert(!body.includes("secret-key"));
});

test("allowed sites on another address can read answers, other sites cannot", async () => {
  const handler = createAgentHandler(
    { ...env, AGENT_ALLOWED_ORIGINS: "https://web.invalid" },
    { runtime: async () => { throw new Error(); }, rateLimit: localRateLimiter() },
  );
  const ask = (origin: string, method = "GET") =>
    handler(
      new Request("https://app.invalid/__akun/agent/threads", {
        method,
        headers: { Origin: origin },
      }),
    );
  const allowed = await ask("https://web.invalid");
  assert.equal(allowed.status, 401);
  assert.equal(
    allowed.headers.get("Access-Control-Allow-Origin"),
    "https://web.invalid",
  );
  const preflight = await ask("https://web.invalid", "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("Access-Control-Allow-Headers")!, /X-File-Name/);
  const other = await ask("https://evil.invalid");
  assert.equal(other.status, 403);
  assert.equal(other.headers.get("Access-Control-Allow-Origin"), null);
});
