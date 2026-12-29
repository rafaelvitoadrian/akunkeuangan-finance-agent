import test from "node:test";
import assert from "node:assert/strict";
import { migrate } from "./fixtures/migrate.js";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  createFinanceActionContext,
  d1FinanceActions,
  handleFinanceAction,
  localFinanceActions,
  parseChange,
} from "../src/finance-actions.js";

const session = {
  target: "https://finance.invalid",
  token: "fixture-bearer",
  resource: "fixture-resource",
  principal: "fixture-user",
};
const threadId = "thread-fixture";
const signal = () => AbortSignal.timeout(10_000);
type Change = Parameters<ReturnType<typeof createFinanceActionContext>>[0];

function fixture(t: { after(fn: () => void): void }) {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const writes: { path: string; method?: string; body: any }[] = [];
  const settings: {
    revision: number;
    permission: string;
    failWrite: boolean;
    refuse?: Response;
  } = { revision: 12, permission: "Initiate", failWrite: false };
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, session.target);
    assert.equal(
      new Headers(options?.headers).get("Authorization"),
      `Bearer ${session.token}`,
    );
    assert.equal(options?.redirect, "manual");
    if (options?.method !== "GET") {
      writes.push({
        path: url.pathname,
        method: options?.method,
        body: JSON.parse(String(options?.body)),
      });
      if (settings.failWrite)
        throw new TypeError("fixture result lost after sending");
      if (settings.refuse) return settings.refuse;
      return Response.json({ data: { id: 35 } });
    }
    switch (url.pathname) {
      case "/api/v2/user/fetchAuthorizedPermissionProfiles":
        return Response.json({
          data: [
            {
              userRoles: [
                {
                  userRoleFunctions: [
                    "AI Chatbot",
                    "AkunKeuangan",
                    "Category",
                    "Transaction",
                  ].map((functionName) => ({
                    function: { functionName },
                    accessLevel: { accessLevelName: settings.permission },
                  })),
                },
              ],
            },
          ],
        });
      case "/api/v1/akunkeuangan":
        return Response.json([{ id: 1, name: "Kas", accountNumber: "AKN001" }]);
      case "/api/v1/akunkeuangan/1":
        return Response.json({
          data: {
            id: 1,
            name: "Kas",
            identRevision: settings.revision,
            identActivationType: 1,
          },
        });
      case "/api/v1/category/lists":
        assert.equal(url.searchParams.get("idAkun"), "1");
        return Response.json([
          { id: 5, categoryName: "Makan", categoryType: 2, account: { id: 1 } },
        ]);
      case "/api/v1/transaksikeuangan/detail":
        assert.equal(url.searchParams.get("idAkun"), "1");
        assert.equal(url.searchParams.get("idTk"), "7");
        return Response.json({
          data: {
            transactionId: 7,
            accountId: 1,
            name: "Siang",
            amount: "12500.55",
            direction: "DEBIT",
            transactionAt: "2026-11-25T12:00:00",
          },
        });
      default:
        assert.fail(`Unexpected ${url.pathname}`);
    }
  };
  return { writes, settings };
}

function route(
  actions: ReturnType<typeof localFinanceActions>,
  proposalId: string,
  decision?: "approve" | "decline",
  scope = threadId,
) {
  const request = new Request(
    "https://ui.invalid/",
    decision ? { method: "POST", body: JSON.stringify({ decision }) } : {},
  );
  return handleFinanceAction({
    request,
    session,
    threadId: scope,
    proposalId,
    signal: signal(),
    actions,
  });
}

async function status(response: Response | Promise<Response>) {
  return ((await (await response).json()) as { status: string }).status;
}

test("six finance actions use the correct backend payload only after individual approval", async (t) => {
  const { writes } = fixture(t);
  const actions = localFinanceActions();
  const changes: Change[] = [
    { tool: "create_account", arguments: { name: "Dompet", accountType: 1 } },
    { tool: "update_account", arguments: { accountId: 1, name: "Kas Baru" } },
    {
      tool: "create_category",
      arguments: { accountId: 1, type: 2, name: "Belanja" },
    },
    {
      tool: "update_category",
      arguments: { accountId: 1, categoryId: 5, name: "Konsumsi" },
    },
    {
      tool: "create_transaction",
      arguments: {
        accountId: 1,
        categoryId: 5,
        name: "Sarapan",
        amount: 2500.25,
        type: 2,
        date: "2026-11-25T08:00:00",
      },
    },
    {
      tool: "update_transaction",
      arguments: { accountId: 1, transactionId: 7, categoryId: 5 },
    },
  ];
  for (const [index, input] of changes.entries()) {
    const output = await createFinanceActionContext(
      actions,
      session,
      threadId,
      signal(),
    )(input);
    assert.equal(writes.length, index);
    assert.equal(output.tool, input.tool);
    assert(output.summary.length > 0);
    assert(!JSON.stringify(output).includes(session.token));
    assert.equal(await status(route(actions, output.proposalId)), "pending");
    assert.equal(
      await status(route(actions, output.proposalId, "approve")),
      "applied",
    );
    assert.equal(
      await status(route(actions, output.proposalId, "approve")),
      "applied",
    );
    assert.equal(writes.length, index + 1);
  }
  assert.deepEqual(
    writes.map(({ method, path }) => `${method} ${path}`),
    [
      "POST /api/v1/akunkeuangan",
      "PUT /api/v1/akunkeuangan",
      "POST /api/v1/category",
      "PUT /api/v1/category",
      "POST /api/v1/transaksikeuangan",
      "PUT /api/v1/transaksikeuangan",
    ],
  );
  assert.equal(writes[0].body.lifecycleEntity.identEntity, undefined);
  assert.equal(writes[1].body.lifecycleEntity.identRevision, 12);
  assert.deepEqual(writes[2].body.akunKeuangan, { id: 1 });
  assert.equal(writes[3].body.category_type, 2);
  assert.equal(writes[4].body.nominal, 2500.25);
  assert.equal(writes[5].body.nominal, "12500.55");
  assert.deepEqual(writes[5].body.category, { id: 5 });
});

test("decline, stale revisions, wrong thread and revoked permission prevent backend writes", async (t) => {
  const { writes, settings } = fixture(t);
  const actions = localFinanceActions();
  const draft = () =>
    createFinanceActionContext(
      actions,
      session,
      threadId,
      signal(),
    )({ tool: "update_account", arguments: { accountId: 1, name: "Edit" } });
  const first = await draft();
  await assert.rejects(
    route(actions, first.proposalId, "approve", "other-thread"),
    { status: 404 },
  );
  assert.equal(
    await status(route(actions, first.proposalId, "decline")),
    "declined",
  );
  assert.equal(
    await status(route(actions, first.proposalId, "approve")),
    "declined",
  );
  const stale = await draft();
  settings.revision++;
  assert.equal(
    await status(route(actions, stale.proposalId, "approve")),
    "expired",
  );
  const revoked = await draft();
  settings.permission = "View";
  await assert.rejects(route(actions, revoked.proposalId, "approve"), {
    status: 403,
  });
  await assert.rejects(draft(), { status: 403 });
  assert.equal(writes.length, 0);
});

test("automatic approval obeys the stored mode and retains permission and duplicate-write protection", async (t) => {
  const { writes, settings } = fixture(t);
  const actions = localFinanceActions();
  const draft = (tool: "create_account" | "update_account") =>
    createFinanceActionContext(
      actions,
      session,
      threadId,
      signal(),
    )(
      tool === "create_account"
        ? { tool, arguments: { name: "Otomatis", accountType: 1 } }
        : { tool, arguments: { accountId: 1, name: "Edit" } },
    );
  const approve = (proposalId: string, approvalMode: string) =>
    handleFinanceAction({
      request: new Request("https://app.invalid/action", {
        method: "POST",
        body: JSON.stringify({ decision: "approve", automatic: true }),
      }),
      session,
      threadId,
      proposalId,
      signal: signal(),
      actions,
      approvalMode,
    });
  const create = await draft("create_account");
  await assert.rejects(approve(create.proposalId, "ask"), {
    code: "APPROVAL_REQUIRED",
  });
  assert.equal(await status(approve(create.proposalId, "auto")), "applied");
  assert.equal(await status(approve(create.proposalId, "auto")), "applied");
  assert.equal(writes.length, 1);
  const edit = await draft("update_account");
  await assert.rejects(approve(edit.proposalId, "auto"), {
    code: "APPROVAL_REQUIRED",
  });
  assert.equal(await status(approve(edit.proposalId, "full")), "applied");
  const revoked = await draft("create_account");
  settings.permission = "View";
  await assert.rejects(approve(revoked.proposalId, "full"), { status: 403 });
  assert.equal(writes.length, 2);
  await actions.deleteThread("another-user", threadId);
  assert(
    await actions.get({
      id: revoked.proposalId,
      resource: session.resource,
      threadId,
    }),
  );
  await actions.deleteThread(session.resource, threadId);
  assert.equal(
    await actions.get({
      id: revoked.proposalId,
      resource: session.resource,
      threadId,
    }),
    null,
  );
});

test("a refused save shows the reason, an expired session can be retried and a server error stays unknown", async (t) => {
  const { writes, settings } = fixture(t);
  const actions = localFinanceActions();
  const draft = () =>
    createFinanceActionContext(
      actions,
      session,
      threadId,
      signal(),
    )({ tool: "create_account", arguments: { name: "Dompet", accountType: 1 } });
  const answer = async (refuse: Response) => {
    settings.refuse = refuse;
    const { proposalId } = await draft();
    const response = await route(actions, proposalId, "approve");
    return { proposalId, body: (await response.json()) as any };
  };
  const refused = await answer(
    Response.json({ message: "Nama rekening sudah dipakai." }, { status: 400 }),
  );
  assert.equal(refused.body.status, "declined");
  assert.equal(
    refused.body.message,
    "Perubahan tidak disimpan. Nama rekening sudah dipakai.",
  );
  assert.equal(
    (await status(route(actions, refused.proposalId, "approve"))),
    "declined",
  );
  assert.equal(writes.length, 1);
  // An empty or technical body never reaches the user.
  const technical = await answer(
    new Response("<html>stack trace</html>", { status: 422 }),
  );
  assert.match(technical.body.reason, /^Server menolak isi perubahan \(kode 422\)/);
  assert.match(
    (await answer(new Response(null, { status: 403 }))).body.reason,
    /tidak memiliki izin/,
  );
  assert.equal(
    (await answer(new Response("oops", { status: 502 }))).body.status,
    "unknown",
  );
  settings.refuse = new Response(null, { status: 401 });
  const { proposalId } = await draft();
  await assert.rejects(route(actions, proposalId, "approve"), {
    code: "INVALID_SESSION",
  });
  settings.refuse = undefined;
  assert.equal(await status(route(actions, proposalId, "approve")), "applied");
});

test("proposals drop placeholders, report ignored fields and name what to correct", () => {
  const parse = (tool: any, args: any) => parseChange({ tool, arguments: args });
  assert.deepEqual(
    parse("create_account", {
      name: "Dompet",
      accountId: 0,
      categoryId: null,
      date: "",
      type: 1,
      amount: 0,
    }),
    {
      change: {
        tool: "create_account",
        arguments: { name: "Dompet", accountType: 1 },
      },
      ignored: ["type", "amount"],
    },
  );
  assert.deepEqual(
    parse("update_transaction", {
      accountId: 1,
      transactionId: 7,
      categoryId: null,
    }).change.arguments,
    { accountId: 1, transactionId: 7, categoryId: null },
  );
  assert.throws(
    () => parse("create_transaction", { accountId: 1, name: "Makan", type: 3 }),
    (error: any) =>
      error.code === "CHANGE_INVALID" &&
      ["amount", "type", "date"].every((field) =>
        error.message.includes(`${field} (`),
      ) &&
      !error.message.includes("name ("),
  );
});

test("D1 claims a proposal once across instances and blocks duplicate writes after an unknown response", async (t) => {
  const { writes, settings } = fixture(t);
  settings.failWrite = true;
  const local = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('OK'); } }",
      d1Databases: { DB: "actions" },
    }),
  );
  t.after(() => local.dispose());
  const db = await local.getD1Database("DB");
  await migrate(db);
  const first = d1FinanceActions(db);
  const second = d1FinanceActions(db);
  const proposal = await createFinanceActionContext(
    first,
    session,
    threadId,
    signal(),
  )({ tool: "create_account", arguments: { name: "Dompet", accountType: 1 } });
  const responses = await Promise.all([
    route(first, proposal.proposalId, "approve"),
    route(second, proposal.proposalId, "approve"),
  ]);
  for (const response of responses)
    assert(["applying", "unknown"].includes(await status(response)));
  assert.equal(
    await status(route(second, proposal.proposalId, "approve")),
    "unknown",
  );
  assert.equal(writes.length, 1);
  const key = { id: proposal.proposalId, resource: session.resource, threadId };
  assert.equal(await first.claimContinuation(key), false);
  await first.transition(key, "unknown", "declined", "Alasan");
  assert.equal((await second.get(key))?.reason, "Alasan");
  await first.transition(key, "declined", "applied");
  assert.equal((await second.get(key))?.reason, undefined);
  const claims = await Promise.all([
    first.claimContinuation(key),
    second.claimContinuation(key),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(
    await second.claimContinuation({ ...key, resource: "other-user" }),
    false,
  );
});
