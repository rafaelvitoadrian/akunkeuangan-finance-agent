import http from "node:http";
import { Readable } from "node:stream";
import { mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { LibSQLStore } from "@mastra/libsql";
import { createAgentHandler, SECURITY_HEADERS } from "./handler.js";
import { createRuntime } from "./runtime.js";
import { modelConfig } from "./config.js";
import { databaseServices } from "./services.js";
import { migrateSqlite, sqliteDatabase } from "./sqlite.js";
import { deleteOldConversations } from "./retention.js";
import { configureTelemetry, flushTelemetry, record } from "./telemetry.js";

// The repository, or /app in the image.
const root = fileURLToPath(new URL("../", import.meta.url));
process.env.MASTRA_TELEMETRY_DISABLED = "true";
if (existsSync(`${root}.env`)) process.loadEnvFile(`${root}.env`);
const env = {
  ...process.env,
  AGENT_ENABLED: process.env.AGENT_ENABLED || "true",
  AGENT_ALLOWED_BACKENDS:
    process.env.AGENT_ALLOWED_BACKENDS ||
    "https://api-ifintrack.rafaelvito.online,http://127.0.0.1:9091,https://dev-ifintrack.rafaelvito.online,http://127.0.0.1:9090,http://192.168.100.210:9090",
  AGENT_ALLOWED_ORIGINS:
    process.env.AGENT_ALLOWED_ORIGINS ||
    "http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:3000",
  // No limit on outgoing requests here, unlike Cloudflare.
  AGENT_MAX_ACCOUNTS: process.env.AGENT_MAX_ACCOUNTS || "200",
};
const config = modelConfig(env, `${root}.env`);
for (const [name, value] of [
  ["AKUN_AI_CUSTOM_BASE__URL", config.baseURL],
  ["AKUN_AI_CUSTOM_API__KEY", config.apiKey],
  ["AKUN_AI_CUSTOM_MODEL", config.model],
])
  if (!value) console.warn(`${name} is not set; Tebby cannot answer yet.`);

let url = process.env.AGENT_SQLITE_URL;
if (!url) {
  mkdirSync(`${root}data`, { recursive: true });
  url = `file:${root}data/agent.db`;
}
const client = createClient({ url, timeout: 5_000 });
if (url.startsWith("file:")) await client.execute("PRAGMA journal_mode = WAL");
await migrateSqlite(client, `${root}migrations`);
const services = databaseServices(sqliteDatabase(client), env);
const runtime = createRuntime(
  new LibSQLStore({ id: "local-finance-memory", client }),
  config,
);
await runtime.ready;
const handler = createAgentHandler(env, {
  ...services,
  runtime: async () => runtime,
});

const cleanUp = () =>
  deleteOldConversations(
    env,
    runtime.memory,
    services.actions,
    services.attachments,
  ).catch((error) =>
    console.error("Old conversations were not deleted:", error?.name),
  );
void cleanUp();
setInterval(cleanUp, 86_400_000).unref();

configureTelemetry(env);
record("server.started");
// Grafana can warn when this stops arriving.
setInterval(() => record("server.alive"), 60_000).unref();
setInterval(() => void flushTelemetry(), 5_000).unref();

async function respond(
  incoming: http.IncomingMessage,
  outgoing: http.ServerResponse,
) {
  // For the container: the server and its database work. The model has its own
  // check in /__akun/agent/health, as restarting does not repair a provider.
  if (incoming.url === "/healthz") {
    await client.execute("SELECT 1");
    outgoing.writeHead(200, {
      "Content-Type": "application/json",
      ...SECURITY_HEADERS,
    });
    outgoing.end('{"status":"UP"}');
    return;
  }
  const controller = new AbortController();
  outgoing.on("close", () => {
    if (!outgoing.writableFinished) controller.abort();
  });
  const request = new Request(
    `http://${incoming.headers.host || "localhost"}${incoming.url}`,
    {
      method: incoming.method,
      headers: incoming.headers as HeadersInit,
      ...(!["GET", "HEAD"].includes(incoming.method || "GET")
        ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" }
        : {}),
      signal: controller.signal,
    } as RequestInit,
  );
  const response = await handler(request);
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body)
    Readable.fromWeb(response.body as any)
      .on("error", () => outgoing.destroy())
      .pipe(outgoing);
  else outgoing.end();
}

const server = http.createServer((incoming, outgoing) => {
  respond(incoming, outgoing).catch(() => {
    // Malformed requests must not stop the server for everyone else.
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(incoming.url === "/healthz" ? 503 : 400).end();
  });
});
const host = process.env.AGENT_BIND || "127.0.0.1";
const port = Number(process.env.AGENT_PORT || 4111);
server.listen(port, host, () =>
  console.log(
    `Finance agent listening on ${host}:${port} (no prompt/token logging).`,
  ),
);

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // Answers in progress may finish; a stuck one must not block the restart.
    setTimeout(() => process.exit(0), 25_000).unref();
    server.close(async () => {
      client.close();
      await flushTelemetry(2_000);
      process.exit(0);
    });
    server.closeIdleConnections();
  });
