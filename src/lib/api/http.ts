// Low-level JSON over fetch with bounded request timeouts and W3C traceparent
// propagation. Never logs request or response bodies: they can carry tokens or
// ciphertext.
import { concatBytes } from "../crypto/base64";
import type { SessionToken } from "../auth/sessionToken";
import { normalizeApiPath, nowMs, tracer, type Span, type SpanContext } from "../trace/tracer";

/** Bounds silence, not total duration: the response headers must arrive, and
 * then the body must keep making progress, within this window. That still
 * fails half-open HTTP/2 connections after sleep/network switch, but never a
 * slow link mid-download (a 200-message page can be ~1 MB). */
export const DEFAULT_HTTP_TIMEOUT_MS = 20_000;

/** `retryAfterMs` for message reads: the server answers them in milliseconds. */
export const READ_RETRY_AFTER_MS = 5_000;

/** Requests to one origin share a connection, so on a slow link an answer waits
 * behind the ones ahead of it. Bytes for any request therefore count as
 * progress for all of them: giving up on a queued answer and asking again only
 * makes the queue longer. This caps how long a request may live on the others'
 * progress alone, in case its own backend is gone. */
export const MAX_QUEUED_MS = 120_000;

/** Per origin: tells each request in flight that the connection is alive. */
const inFlight = new Map<string, Set<() => void>>();

function connectionProgress(origin: string): void {
  for (const alive of inFlight.get(origin) ?? []) alive();
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly detail: string,
    /** Parsed JSON error body, when there was one. */
    readonly body: unknown = undefined,
  ) {
    super(`HTTP ${status} on ${path}${detail ? `: ${detail}` : ""}`);
    this.name = "HttpError";
  }
}

export class TimeoutError extends Error {
  constructor(
    readonly path: string,
    readonly timeoutMs: number,
  ) {
    super(`Request timed out after ${Math.round(timeoutMs / 1000)}s on ${path}`);
    this.name = "TimeoutError";
  }
}

export interface RequestOptions {
  priority?: RequestPriority | undefined;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  token?: string | SessionToken | undefined;
  /** Sent as JSON, or as is when it is a Uint8Array. */
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Silence allowed on every attempt but the last. Idempotent reads only: a
   * lost answer is asked for again soon, and the last attempt still has the
   * patience a slow link needs. */
  retryAfterMs?: number | undefined;
  /** Lets the request outlive the page (browsers cap such bodies at 64 KiB). */
  keepalive?: boolean | undefined;
  traceParent?: SpanContext | undefined;
  /** Extra attempts after a timeout, network error or 502/503/504. Default: 1 for
   * GET (idempotent), 0 otherwise. */
  retries?: number | undefined;
}

/** Answers a gateway sends while a backend is restarting or gone. */
const RETRY_STATUSES = new Set([502, 503, 504]);

/** Worth one more try: during a server rollout the proxy can route a request
 * to a pod that is already shutting down, where it hangs or 502s; a fresh
 * request lands on a live one. */
function isTransient(err: unknown): boolean {
  if (err instanceof TimeoutError) return true;
  if (err instanceof HttpError) return RETRY_STATUSES.has(err.status);
  return err instanceof TypeError; // fetch's network failure
}

function backoff(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function requestJson(baseUrl: string, path: string, opts: RequestOptions = {}): Promise<unknown> {
  const body = await requestBytes(baseUrl, path, opts);
  return body && (JSON.parse(new TextDecoder().decode(body)) as unknown);
}

/** The raw response body; null for 204. */
export async function requestBytes(baseUrl: string, path: string, opts: RequestOptions = {}): Promise<Uint8Array | null> {
  if (typeof opts.token === "object") {
    const source = opts.token;
    const token = await source.get();
    try {
      return await requestBytes(baseUrl, path, { ...opts, token });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 401) || opts.signal?.aborted) throw err;
      return requestBytes(baseUrl, path, { ...opts, token: await source.get(token) });
    }
  }
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  let left = opts.retries ?? (method === "GET" ? 1 : 0);
  for (let attemptNumber = 1; ; attemptNumber++) {
    try {
      const timeoutMs = left > 0 && opts.retryAfterMs ? opts.retryAfterMs : (opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
      return await attempt(baseUrl, path, method, opts, timeoutMs, attemptNumber);
    } catch (err) {
      if (left <= 0 || opts.signal?.aborted || !isTransient(err)) throw err;
      left--;
      await backoff(250 + Math.random() * 500, opts.signal);
    }
  }
}

async function attempt(baseUrl: string, path: string, method: string, opts: RequestOptions, timeoutMs: number, attemptNumber: number): Promise<Uint8Array | null> {
  const url = new URL(path, baseUrl);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const normalizedPath = normalizeApiPath(url.pathname);
  const span = tracer.startSpan(`${method} ${normalizedPath}`, {
    kind: "client",
    parent: opts.traceParent,
    attributes: {
      "happy.component": "http",
      "happy.http.attempt": attemptNumber,
      "happy.http.visibility": globalThis.document?.visibilityState,
      "http.request.method": method,
      "url.path": normalizedPath,
    },
  });

  const headers: Record<string, string> = {
    Accept: "application/json",
    traceparent: span.traceparent(),
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const raw = opts.body instanceof Uint8Array;
  if (opts.body !== undefined) headers["Content-Type"] = raw ? "application/octet-stream" : "application/json";

  const ctrl = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => ctrl.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastOwn = Date.now();
  // Re-armed on every body chunk, so only a stalled transfer times out.
  const arm = () => {
    if (timeoutMs <= 0) return;
    const queued = Date.now() - lastOwn;
    if (queued > 0 && queued + timeoutMs > MAX_QUEUED_MS) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
  };
  arm();
  const progress = () => {
    lastOwn = Date.now();
    connectionProgress(url.origin);
  };
  const peers = inFlight.get(url.origin) ?? new Set();
  span.setAttribute("happy.http.in_flight", peers.size);
  inFlight.set(url.origin, peers.add(arm));

  // Measure both phases on this device. Browser and server wall clocks
  // can be farther apart than the whole request takes.
  const fetchStart = globalThis.performance?.now();
  const started = nowMs();
  let received: number | undefined;
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? null : raw ? (opts.body as BufferSource) : JSON.stringify(opts.body),
      signal: ctrl.signal,
      priority: opts.priority ?? "auto",
      keepalive: opts.keepalive ?? false,
      credentials: "omit",
      // The server answers `Cache-Control: no-store`. Never ask for it here:
      // any other cache mode makes Chromium skip its CORS preflight cache too,
      // which costs an extra round trip on every request.
      cache: "default",
      referrerPolicy: "no-referrer",
    });
    received = nowMs();
    span.setAttribute("happy.http.headers_ms", Math.max(0, Math.round(received - started)));
    progress();
    span.setAttribute("http.response.status_code", res.status);
    if (!res.ok) {
      let detail = "";
      let body: unknown;
      try {
        const j = (await res.json()) as { error?: unknown; message?: unknown };
        body = j;
        detail = typeof j.error === "string" ? j.error : typeof j.message === "string" ? j.message : "";
      } catch {
        /* non-JSON error body */
      }
      const err = new HttpError(res.status, url.pathname, detail.slice(0, 200), body);
      span.recordError(err);
      throw err;
    }
    const out = res.status === 204 ? null : await readBody(res, progress);
    if (fetchStart !== undefined) recordNetworkTiming(span, url.href, fetchStart);
    span.setOk({ "happy.http.decoded_bytes": out?.byteLength ?? 0 });
    return out;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (timedOut) {
      const te = new TimeoutError(url.pathname, timeoutMs);
      span.recordError(te, { "happy.http.timed_out": true, "happy.http.timeout_ms": timeoutMs });
      throw te;
    }
    span.recordError(err);
    throw err;
  } finally {
    clearTimeout(timer);
    peers.delete(arm);
    opts.signal?.removeEventListener("abort", onCallerAbort);
    if (received !== undefined) span.setAttribute("happy.http.body_ms", Math.max(0, Math.round(nowMs() - received)));
    span.end();
  }
}

// Resource Timing is optional. Ignore ambiguous concurrent reads and entries
// with cross-origin timing redacted. Never export the URL or server headers.
function recordNetworkTiming(span: Span, href: string, start: number): void {
  const entries = performance.getEntriesByName?.(href, "resource") as PerformanceResourceTiming[] | undefined;
  const matches = entries?.filter((e) => e.initiatorType === "fetch" && e.startTime >= start);
  if (matches?.length !== 1) return;
  const e = matches[0]!;
  if (!e.requestStart || !e.responseStart) return;
  span.setAttributes({
    "network.protocol.name": e.nextHopProtocol,
    "happy.http.before_request_ms": Math.round(e.requestStart - e.startTime),
    "happy.http.dns_ms": Math.round(e.domainLookupEnd - e.domainLookupStart),
    "happy.http.connect_ms": Math.round(e.connectEnd - e.connectStart),
    "happy.http.ttfb_ms": Math.round(e.responseStart - e.requestStart),
    "happy.http.download_ms": Math.round(e.responseEnd - e.responseStart),
    "happy.http.transfer_bytes": e.transferSize,
  });
}

/** Reads the body, calling `progress` on every received chunk. */
async function readBody(res: Response, progress: () => void): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatBytes(...chunks);
    progress();
    chunks.push(value);
  }
}
