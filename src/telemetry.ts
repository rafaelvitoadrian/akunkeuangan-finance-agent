/** Optional export to Grafana as OTLP/HTTP log records, see docs/GRAFANA.md.
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set; requests then pass through
 * untouched. When it is on, an answer never waits for Grafana: records go to a
 * bounded buffer, are sent once in the background and are dropped on failure.
 *
 * Records hold route patterns, codes and durations only: never prompts,
 * answers, names, amounts, tokens or addresses. */
import { diagnose } from "./diagnostics.js";
import type { AgentEnv } from "./security.js";

type Attributes = Record<string, string | number | undefined>;
type Severity = "INFO" | "WARN" | "ERROR";
type Destination = {
  url: string;
  headers: Record<string, string>;
  resource: unknown;
};

const SEND_TIMEOUT_MS = 5_000;
const MAX_BUFFERED = 500;
const SEVERITY_NUMBER = { INFO: 9, WARN: 13, ERROR: 17 };

let configured: string | undefined;
let destination: Destination | undefined;
let buffer: unknown[] = [];
let failing = false;

const attributes = (values: Attributes) =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({
      key,
      value:
        typeof value === "number"
          ? { doubleValue: value }
          : { stringValue: value },
    }));

/** "key=value,key=value" with URL-encoded values, the format Grafana shows. */
function parseHeaders(raw: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const pair of raw.split(",")) {
    const at = pair.indexOf("=");
    if (at < 1) continue;
    headers.set(
      pair.slice(0, at).trim(),
      decodeURIComponent(pair.slice(at + 1).trim()),
    );
  }
  return Object.fromEntries(headers);
}

/** Cheap to repeat: Cloudflare hands over its settings with every request. */
export function configureTelemetry(env: AgentEnv, platform = "docker") {
  const setting = (name: string) => String(env[name] ?? "").trim();
  const endpoint =
    setting("OTEL_SDK_DISABLED").toLowerCase() === "true"
      ? ""
      : setting("OTEL_EXPORTER_OTLP_ENDPOINT");
  const headers = setting("OTEL_EXPORTER_OTLP_HEADERS");
  const service = setting("OTEL_SERVICE_NAME") || "akunkeuangan-finance-agent";
  const key = JSON.stringify([endpoint, headers, service]);
  if (key === configured) return;
  configured = key;
  destination = undefined;
  buffer = [];
  failing = false;
  if (!endpoint) return;
  try {
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/logs`;
    destination = {
      url: url.href,
      headers: parseHeaders(headers),
      resource: {
        attributes: attributes({
          "service.name": service,
          "service.instance.id": platform,
        }),
      },
    };
  } catch {
    console.warn(
      "OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_HEADERS is invalid; Tebby runs without Grafana.",
    );
  }
}

export function record(
  event: string,
  values: Attributes = {},
  severity: Severity = "INFO",
) {
  if (!destination || buffer.length >= MAX_BUFFERED) return;
  buffer.push({
    timeUnixNano: `${Date.now()}000000`,
    severityNumber: SEVERITY_NUMBER[severity],
    severityText: severity,
    body: { stringValue: event },
    attributes: attributes({ event, ...values }),
  });
}

/** Sends what is waiting. Never rejects and never retries. */
export async function flushTelemetry(timeoutMs = SEND_TIMEOUT_MS) {
  const target = destination;
  if (!target || !buffer.length) return;
  const logRecords = buffer;
  buffer = [];
  let problem = "";
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: target.headers,
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: target.resource,
            scopeLogs: [{ scope: { name: "tebby" }, logRecords }],
          },
        ],
      }),
      // The credentials belong to the configured address only.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) problem = `HTTP ${response.status}`;
    await response.body?.cancel();
  } catch {
    problem ||= "no connection";
  }
  if (target !== destination || Boolean(problem) === failing) return;
  // Once per outage, so it does not fill the local log.
  failing = Boolean(problem);
  if (failing)
    console.warn(
      `Grafana does not accept data (${problem}); Tebby is not affected.`,
    );
  else console.log("Grafana accepts data again.");
}

const ROUTE =
  /^\/(config|health|chat|quick-entry|threads(\/:id(\/(actions\/:id|attachments(\/:id(\/pages\/:page)?)?))?)?)$/;

function routeOf(request: Request) {
  const path = new URL(request.url).pathname
    .replace(/^\/__akun\/agent/, "")
    .replace(/[a-f0-9]{8}-[a-f0-9-]{27}/gi, ":id")
    .replace(/\/pages\/\d+$/, "/pages/:page");
  // Whatever else a client invents may hold anything, so it is not sent.
  return ROUTE.test(path) ? path : "unmatched";
}

export type RequestWatch = {
  failed(phase: string, error: unknown): void;
  /** Returns the response to send; a stream is recorded when it ends. */
  finish(response: Response): Response;
};

const IGNORED: RequestWatch = {
  failed() {},
  finish: (response) => response,
};

export function watchRequest(
  request: Request,
  traceId: string,
  waitUntil?: (work: Promise<unknown>) => void,
): RequestWatch {
  if (!destination || request.method === "OPTIONS") return IGNORED;
  const started = Date.now();
  let failure: Attributes = {};
  let firstText: number | undefined;
  let finished = false;
  const end = (status: number, cancelled = false) => {
    if (finished) return;
    finished = true;
    // Stopping an answer is the user's choice, not a failure.
    if (cancelled || request.signal.aborted) {
      cancelled = true;
      failure = {};
    }
    const outcome = cancelled
      ? "cancelled"
      : failure.code || status >= 400
        ? "error"
        : "ok";
    record(
      "request.finished",
      {
        trace_id: traceId,
        method: request.method,
        route: routeOf(request),
        status,
        outcome,
        duration_ms: Date.now() - started,
        first_text_ms: firstText,
        ...failure,
      },
      outcome !== "error"
        ? "INFO"
        : status < 500 && status >= 400
          ? "WARN"
          : "ERROR",
    );
    // Cloudflare stops an isolate between requests, so it sends right away.
    try {
      waitUntil?.(flushTelemetry());
    } catch {
      // The request is already over; the next one sends the record.
    }
  };
  return {
    failed(phase, error) {
      const { code, upstreamStatus } = diagnose(error);
      failure = { phase, code, upstream_status: upstreamStatus };
    },
    finish(response) {
      const { status } = response;
      if (
        !response.body ||
        !response.headers.get("Content-Type")?.startsWith("text/event-stream")
      ) {
        end(status);
        return response;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              end(status);
              controller.close();
              return;
            }
            if (
              firstText === undefined &&
              decoder.decode(value, { stream: true }).includes('"text-delta"')
            )
              firstText = Date.now() - started;
            controller.enqueue(value);
          } catch (error) {
            failure.code ??= "STREAM_BROKEN";
            end(status);
            controller.error(error);
          }
        },
        cancel(reason) {
          end(status, true);
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status, headers: response.headers });
    },
  };
}
