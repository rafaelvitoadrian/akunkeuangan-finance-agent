import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  configureTelemetry,
  flushTelemetry,
  record,
  watchRequest,
} from "../src/telemetry.js";
import { createAgentHandler } from "../src/handler.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  configureTelemetry({});
  for (const clean of cleanups.splice(0)) clean();
});

/** A fake Grafana. `answer` decides the status; undefined never answers. */
async function collector(answer: () => number | undefined) {
  const received: { url: string; headers: any; text: string }[] = [];
  const server = http.createServer(async (incoming, outgoing) => {
    let text = "";
    for await (const part of incoming) text += part;
    received.push({ url: incoming.url!, headers: incoming.headers, text });
    const status = answer();
    if (status) outgoing.writeHead(status).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const records = () =>
    received.flatMap(({ text }) =>
      JSON.parse(text).resourceLogs[0].scopeLogs[0].logRecords.map(
        (entry: any) => ({
          severity: entry.severityText,
          ...Object.fromEntries(
            entry.attributes.map(({ key, value }: any) => [
              key,
              value.stringValue ?? value.doubleValue,
            ]),
          ),
        }),
      ),
    );
  return { url: `http://127.0.0.1:${port}/otlp`, received, records };
}

function captureLog() {
  const lines: string[] = [];
  const { log, warn } = console;
  console.log = console.warn = (value) => void lines.push(String(value));
  cleanups.push(() => Object.assign(console, { log, warn }));
  return lines;
}

const chat = (url = "https://tebby.test/__akun/agent/chat") =>
  new Request(url, { method: "POST" });
const stream = (...parts: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts)
          controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );

test("without a usable endpoint nothing is sent and responses stay untouched", async () => {
  const grafana = await collector(() => 200);
  const log = captureLog();
  for (const env of [
    {},
    // Compose passes unset variables as empty text.
    { OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_HEADERS: "" },
    { OTEL_EXPORTER_OTLP_ENDPOINT: grafana.url, OTEL_SDK_DISABLED: "true" },
    { OTEL_EXPORTER_OTLP_ENDPOINT: "not an address" },
    {
      OTEL_EXPORTER_OTLP_ENDPOINT: grafana.url,
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=%E0%A4%A private-key",
    },
  ]) {
    configureTelemetry(env);
    const response = stream("x");
    assert.equal(watchRequest(chat(), "trace").finish(response), response);
    record("server.alive");
    await flushTelemetry();
  }
  assert.equal(grafana.received.length, 0);
  assert.equal(log.length, 2, "both invalid settings are reported");
  assert.ok(!log.join().includes("private-key"));
});

test("a request is recorded once, with codes and durations only", async () => {
  const grafana = await collector(() => 200);
  configureTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: grafana.url + "/",
    OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20abc%3D%3D,X-Scope=1",
  });
  const work: Promise<unknown>[] = [];
  const watch = watchRequest(chat(), "trace-1", (promise) =>
    work.push(promise),
  );
  const answer = watch.finish(
    stream(
      'data: {"type":"start"}\n\n',
      'data: {"type":"text-delta","delta":"private-answer"}\n\n',
    ),
  );
  assert.equal(work.length, 0, "recorded when the answer ends");
  assert.match(await answer.text(), /start[\s\S]*private-answer/);
  assert.equal(work.length, 1);
  await Promise.all(work);

  assert.equal(grafana.received[0].url, "/otlp/v1/logs");
  assert.equal(grafana.received[0].headers.authorization, "Basic abc==");
  assert.equal(grafana.received[0].headers["x-scope"], "1");
  const [entry] = grafana.records();
  assert.deepEqual(
    [entry.event, entry.route, entry.status, entry.outcome, entry.severity],
    ["request.finished", "/chat", 200, "ok", "INFO"],
  );
  assert.ok(entry.duration_ms >= entry.first_text_ms);

  for (const path of [
    "/threads/0b8f3f56-6a43-4bb1-9a53-0a1b2c3d4e5f",
    "/private-path",
    "/threads/private-name",
  ])
    watchRequest(
      new Request(`https://tebby.test/__akun/agent${path}?q=private-query`),
      "trace-2",
    ).finish(Response.json({ private: "private-body" }));
  await flushTelemetry();
  assert.deepEqual(
    grafana
      .records()
      .slice(1)
      .map((item) => item.route),
    ["/threads/:id", "unmatched", "unmatched"],
  );
  assert.ok(!grafana.received.some(({ text }) => text.includes("private-")));
});

test("failures keep their code, and stopping an answer is not a failure", async () => {
  const grafana = await collector(() => 200);
  configureTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: grafana.url });
  const failed = watchRequest(chat(), "trace");
  const answer = failed.finish(stream("partial"));
  failed.failed(
    "provider-or-tool",
    Object.assign(new Error("private-detail"), { statusCode: 402 }),
  );
  await answer.text();

  const stopped = watchRequest(chat(), "trace").finish(
    new Response(new ReadableStream({ pull() {} }), {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  await stopped.body!.cancel();

  // The Docker server ends the stream normally after the browser has left.
  const left = new AbortController();
  const abandoned = watchRequest(
    new Request(chat(), { signal: left.signal }),
    "trace",
  );
  const rest = abandoned.finish(stream("partial"));
  left.abort();
  abandoned.failed("provider-or-tool", left.signal.reason);
  await rest.text();

  const broken = watchRequest(chat(), "trace").finish(
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("private-detail"));
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    ),
  );
  await assert.rejects(broken.text());

  await createAgentHandler(
    { AGENT_ENABLED: "true" },
    { runtime: async () => assert.fail(), rateLimit: async () => {} },
  )(chat());
  await flushTelemetry();
  assert.deepEqual(
    grafana
      .records()
      .map(({ outcome, severity, code, status }) => [
        outcome,
        severity,
        code,
        status,
      ]),
    [
      ["error", "ERROR", "PROVIDER_QUOTA_OR_RATE_LIMIT", 200],
      ["cancelled", "INFO", undefined, 200],
      ["cancelled", "INFO", undefined, 200],
      ["error", "ERROR", "STREAM_BROKEN", 200],
      ["error", "WARN", "LOGIN_REQUIRED", 401],
    ],
  );
  assert.ok(!grafana.received.some(({ text }) => text.includes("private-")));
});

test("an unreachable, silent or refusing Grafana never delays or breaks Tebby", async () => {
  const log = captureLog();
  let status: number | undefined = 401;
  const grafana = await collector(() => status);
  const closed = await collector(() => 200);
  cleanups.splice(cleanups.length - 1)[0]();

  configureTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: closed.url });
  record("server.alive");
  await flushTelemetry();
  assert.equal(log.length, 1);

  configureTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: grafana.url });
  for (let round = 0; round < 3; round++) {
    record("server.alive");
    await flushTelemetry();
  }
  assert.equal(log.length, 2, "one line per outage");
  assert.match(log[1], /HTTP 401/);

  status = undefined;
  const work: Promise<unknown>[] = [];
  const started = Date.now();
  const watch = watchRequest(chat(), "trace", () => {
    work.push(flushTelemetry(300));
    throw new Error("the request is over");
  });
  assert.equal(await watch.finish(stream("answer")).text(), "answer");
  assert.ok(Date.now() - started < 250, "the answer does not wait");
  await Promise.all(work);

  // Records made while nothing can be sent stay bounded, then are dropped.
  for (let index = 0; index < 5_000; index++) record("server.alive");
  status = 200;
  await flushTelemetry();
  assert.equal(
    JSON.parse(grafana.received.at(-1)!.text).resourceLogs[0].scopeLogs[0]
      .logRecords.length,
    500,
  );
  assert.match(log.at(-1)!, /accepts data again/);
});
