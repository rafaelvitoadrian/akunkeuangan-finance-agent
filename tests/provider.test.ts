import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { LibSQLStore } from "@mastra/libsql";
import { createRuntime } from "../src/runtime.js";
import { diagnose } from "../src/diagnostics.js";
import { modelConfig } from "../src/config.js";

type Reply = (request: any, response: http.ServerResponse) => void;
async function provider(t: any, reply: Reply) {
  const seen: any[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push(JSON.parse(body));
    reply(seen.at(-1), response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { seen, url: `http://127.0.0.1:${(server.address() as any).port}/v1` };
}
const answer: Reply = ({ model }, response) => {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const event = (choice: object) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, ...choice }] })}\n\n`;
  response.end(
    event({ delta: { role: "assistant", content: "OK" } }) +
      event({ delta: {}, finish_reason: "stop" }) +
      "data: [DONE]\n\n",
  );
};
const open = (config: any) =>
  createRuntime(
    new LibSQLStore({ id: crypto.randomUUID(), url: ":memory:" }),
    { apiKey: "k", model: "utama", ...config },
  );

test("the spare model answers when the main one fails, and nothing answers without it", async (t) => {
  const main = await provider(t, (_, response) => {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end('{"error":{"message":"rusak"}}');
  });
  const spare = await provider(t, answer);
  await assert.rejects(
    open({ baseURL: main.url }).probeModel(AbortSignal.timeout(5000)),
  );
  await open({
    baseURL: main.url,
    fallback: { baseURL: spare.url, apiKey: "k2", model: "cadangan" },
  }).probeModel(AbortSignal.timeout(5000));
  assert.deepEqual(
    spare.seen.map(({ model }) => model),
    ["cadangan"],
  );
  assert.equal(main.seen.length, 2);
});

test("an unreachable provider is reported as an outage of the AI service", async () => {
  await assert.rejects(
    open({ baseURL: "http://127.0.0.1:9/v1" }).probeModel(
      AbortSignal.timeout(10_000),
    ),
    (error) => diagnose(error).code === "PROVIDER_UNAVAILABLE",
  );
});

test("the spare model uses the main provider unless another one is configured", () => {
  const env = {
    AKUN_AI_PROVIDER: "custom",
    AKUN_AI_CUSTOM_BASE__URL: "https://a.invalid/v1",
    AKUN_AI_CUSTOM_API__KEY: "a",
    AKUN_AI_CUSTOM_MODEL: "utama",
  };
  assert.equal(modelConfig(env).fallback, undefined);
  assert.deepEqual(modelConfig({ ...env, AGENT_FALLBACK_MODEL: "b" }).fallback, {
    model: "b",
    baseURL: "https://a.invalid/v1",
    apiKey: "a",
  });
});
