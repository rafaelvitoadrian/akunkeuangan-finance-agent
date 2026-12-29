import test from "node:test";
import assert from "node:assert/strict";
import { MessageList } from "@mastra/core/agent/message-list";
import type { MastraDBMessage } from "@mastra/core/memory";
import { localFinanceActions } from "../src/finance-actions.js";
import { claimTaskContinuation } from "../src/task-continuation.js";

test("long tasks retain the original request and verified progress after the history window moves", async () => {
  const actions = localFinanceActions();
  const threadId = crypto.randomUUID();
  const resource = "owner";
  let messages: MastraDBMessage[] = new MessageList({
    threadId,
    resourceId: resource,
  })
    .add(
      {
        id: "user-original",
        role: "user",
        parts: [
          { type: "text", text: "Buat 20 transaksi acak di rekening Utama" },
        ],
      },
      "input",
    )
    .get.all.db();
  const limits: boolean[] = [];
  for (let index = 1; index <= 20; index++) {
    const id = crypto.randomUUID();
    await actions.put({
      id,
      resource,
      threadId,
      change: {
        tool: "create_transaction",
        arguments: {
          accountId: 1,
          name: `Transaksi ${index}`,
          amount: index * 1000,
          type: 2,
          date: "2026-11-01T12:00",
        },
      },
      fingerprint: "fixture",
      expiresAt: Date.now() + 60_000,
      status: "applied",
    });
    const answer = new MessageList({ threadId, resourceId: resource })
      .add(
        {
          id: `assistant-${id}`,
          role: "assistant",
          parts: [
            {
              type: "tool-prepare_finance_change",
              state: "output-available",
              toolCallId: id,
              input: {},
              output: { proposalId: id },
            },
          ],
        },
        "response",
      )
      .get.all.db();
    messages.push(...answer);
    const continuation = await claimTaskContinuation(
      messages,
      actions,
      resource,
      threadId,
      id,
      true,
    );
    assert.equal(
      continuation.metadata.continuationTask.request,
      "Buat 20 transaksi acak di rekening Utama",
    );
    assert.deepEqual(continuation.metadata.continuationTask.applied, {
      create_transaction: index,
    });
    assert.match(continuation.parts[0].text, /Buat 20 transaksi acak/);
    limits.push(continuation.limitReached);
    const { limitReached: _, ...turn } = continuation;
    messages.push(
      ...new MessageList({ threadId, resourceId: resource })
        .add(turn, "input")
        .get.all.db(),
    );
    messages = messages.slice(-24);
  }
  assert(!messages.some((message) => message.id === "user-original"));
  assert.equal(limits.filter(Boolean).length, 0);
});

test("automatic saving stops at the limit, while changes the user approves do not", async () => {
  const actions = localFinanceActions();
  const threadId = crypto.randomUUID();
  const claim = async (applied: number, automatic: boolean) => {
    const id = crypto.randomUUID();
    await actions.put({
      id,
      resource: "owner",
      threadId,
      change: { tool: "create_account", arguments: { name: "A", accountType: 1 } },
      fingerprint: "fixture",
      expiresAt: Date.now() + 60_000,
      status: "applied",
    });
    const list = new MessageList({ threadId, resourceId: "owner" });
    list.add(
      {
        id: "continuation-before",
        role: "user",
        metadata: {
          continuationTask: {
            request: "Buat banyak rekening",
            applied: { create_account: applied },
          },
        },
        parts: [{ type: "text", text: "lanjut" }],
      } as any,
      "input",
    );
    list.add(
      {
        id: `assistant-${id}`,
        role: "assistant",
        parts: [
          {
            type: "tool-prepare_finance_change",
            state: "output-available",
            toolCallId: id,
            input: {},
            output: { proposalId: id },
          },
        ],
      } as any,
      "response",
    );
    return claimTaskContinuation(
      list.get.all.db(),
      actions,
      "owner",
      threadId,
      id,
      automatic,
    );
  };
  assert.equal((await claim(23, true)).limitReached, false);
  const last = await claim(24, true);
  assert.equal(last.limitReached, true);
  assert.match(last.parts[0].text, /Jangan membuat usulan lagi/);
  assert.equal((await claim(24, false)).limitReached, false);
});
