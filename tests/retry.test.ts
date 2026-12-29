import test from "node:test";
import assert from "node:assert/strict";
import { retryFetch, retryWait } from "../src/retry.js";

test("transient provider failures retry ten times, respect Retry-After and then return the last failure", async () => {
  let calls = 0;
  const waits: number[] = [];
  const response = await retryFetch(
    "https://fixture.invalid",
    { method: "POST", body: "fictional", signal: AbortSignal.timeout(1000) },
    {
      retries: 10,
      fetch: async () => {
        calls++;
        return new Response("busy", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      },
      wait: async (ms) => {
        waits.push(ms);
      },
    },
  );
  assert.equal(response.status, 429);
  assert.equal(calls, 11);
  assert.deepEqual(waits, Array(10).fill(2000));
});

test("network recovery retries reads but never automatically replays writes or permanent failures", async () => {
  let calls = 0;
  const send = async () => {
    if (++calls === 1) throw new TypeError("connection reset");
    return Response.json({ ok: true });
  };
  assert.equal(
    (
      await retryFetch(
        "https://fixture.invalid",
        {},
        { fetch: send, wait: async () => {} },
      )
    ).status,
    200,
  );
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    retryFetch("https://fixture.invalid", { method: "POST" }, { fetch: send }),
    TypeError,
  );
  assert.equal(calls, 1);
  for (const status of [400, 401, 402, 403, 404, 422]) {
    calls = 0;
    await retryFetch(
      "https://fixture.invalid",
      {},
      {
        fetch: async () => {
          calls++;
          return new Response(null, { status });
        },
      },
    );
    assert.equal(calls, 1);
  }
});

test("canceling backoff stops retries immediately and a partial stream is never restarted", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    retryFetch(
      "https://fixture.invalid",
      { signal: controller.signal },
      {
        fetch: async () => {
          calls++;
          return new Response(null, { status: 503 });
        },
        wait: async () => {
          controller.abort();
          controller.signal.throwIfAborted();
        },
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
  const waiting = new AbortController();
  const pending = retryWait(60_000, waiting.signal);
  waiting.abort();
  await assert.rejects(pending, { name: "AbortError" });
  calls = 0;
  const response = await retryFetch(
    "https://fixture.invalid",
    {},
    {
      fetch: async () => {
        calls++;
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.error(new TypeError("stream interrupted"));
            },
          }),
        );
      },
    },
  );
  await assert.rejects(response.text());
  assert.equal(calls, 1);
});
