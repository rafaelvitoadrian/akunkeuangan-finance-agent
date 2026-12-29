import {
  AGENT_MAX_RETRIES,
  AGENT_READ_TIMEOUT_MS,
} from "../vendor/src/utils/agent-policy.js";

const retryStatuses = new Set([408, 429, 500, 502, 503, 504]);
export function retryDelay(attempt: number, retryAfter: string | null) {
  const seconds = retryAfter == null ? NaN : Number(retryAfter);
  const requested = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(retryAfter || "") - Date.now();
  return Number.isFinite(requested)
    ? Math.max(0, requested)
    : Math.min(8_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

export async function retryWait(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// Never replay a consumed response, partial stream, or finance write.
export async function retryFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: {
    fetch?: typeof fetch;
    wait?: typeof retryWait;
    retries?: number;
    timeoutMs?: number;
    /** Limit until the response starts, separate from reading its body. */
    startTimeoutMs?: number;
    /** Give up instead of waiting longer than this for one retry. */
    maxWaitMs?: number;
  } = {},
) {
  const signal =
    init.signal || (input instanceof Request ? input.signal : undefined);
  const send = options.fetch || globalThis.fetch;
  const retries = options.retries ?? AGENT_MAX_RETRIES;
  const safe = ["GET", "HEAD"].includes(
    (
      init.method || (input instanceof Request ? input.method : "GET")
    ).toUpperCase(),
  );
  // Provider POSTs opt in explicitly; finance writes never call this with retries.
  const attempts = safe || options.retries !== undefined ? retries : 0;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let after: string | null = null;
    const start = new AbortController();
    const timer =
      options.startTimeoutMs &&
      setTimeout(
        () => start.abort(new DOMException("No response", "TimeoutError")),
        options.startTimeoutMs,
      );
    try {
      const response = await send(input, {
        ...init,
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          start.signal,
          AbortSignal.timeout(options.timeoutMs ?? AGENT_READ_TIMEOUT_MS),
        ]),
      });
      after = response.headers.get("Retry-After");
      if (
        !retryStatuses.has(response.status) ||
        attempt >= attempts ||
        (after && retryDelay(attempt, after) > (options.maxWaitMs ?? Infinity))
      )
        return response;
      await response.body?.cancel();
    } catch (error) {
      signal?.throwIfAborted();
      if (
        attempt >= attempts ||
        !(
          error instanceof TypeError ||
          (error instanceof Error &&
            ["TimeoutError", "AbortError"].includes(error.name))
        )
      )
        throw error;
    } finally {
      clearTimeout(timer);
    }
    await (options.wait || retryWait)(
      retryDelay(attempt, after),
      signal || undefined,
    );
  }
}
