import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tracer } from "../trace/tracer";
import { HttpError, MAX_QUEUED_MS, requestJson, TimeoutError } from "./http";

describe("requestJson", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    tracer.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("injects W3C traceparent and nests under an explicit traceParent", async () => {
    const fetchMock = vi.fn(async (_url: URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const parent = tracer.startSpan("sessions.sync");
    const res = await requestJson("https://h.example", "/v3/sessions/abc123/messages", {
      token: "tok",
      traceParent: parent.context,
    });
    parent.end();

    expect(res).toEqual({ ok: true });
    const httpSpan = tracer.recentSpans().find((s) => s.name === "GET /v3/sessions/:id/messages");
    expect(httpSpan).toBeDefined();
    expect(httpSpan!.traceId).toBe(parent.context.traceId);
    expect(httpSpan!.parentSpanId).toBe(parent.context.spanId);
    expect(httpSpan!.attributes["http.response.status_code"]).toBe(200);
    // Token must never appear in span attributes.
    expect(JSON.stringify(httpSpan!.attributes)).not.toContain("tok");
  });

  it("separates connection and download time without exporting the resource URL", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    vi.stubGlobal("performance", {
      now: () => 10,
      getEntriesByName: () => [{
        initiatorType: "fetch", startTime: 12, requestStart: 22, responseStart: 42, responseEnd: 75,
        connectStart: 14, connectEnd: 22, nextHopProtocol: "h2", name: "private-url",
      }],
    });
    await requestJson("https://h.example", "/v1/machines");
    const attrs = tracer.recentSpans().at(-1)!.attributes;
    expect(attrs).toMatchObject({ "happy.http.connect_ms": 8, "happy.http.ttfb_ms": 20, "happy.http.download_ms": 33 });
    expect(JSON.stringify(attrs)).not.toContain("private-url");
  });

  it("leaves the cache mode alone: any other bypasses the browser's preflight cache", async () => {
    const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await requestJson("https://h.example", "/v1/machines");
    expect(fetchMock.mock.calls[0]![1]!.cache).toBe("default");
  });

  it("aborts hung requests after timeoutMs instead of hanging forever", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );

    const p = requestJson("https://h.example", "/v2/sessions", { timeoutMs: 5_000, retries: 0 });
    const caught = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await caught;
    expect(err).toBeInstanceOf(TimeoutError);

    const span = tracer.recentSpans().find((s) => s.name === "GET /v2/sessions");
    expect(span?.status.code).toBe("error");
    expect(span?.attributes["happy.http.timed_out"]).toBe(true);
  });

  /** A 200 whose body arrives as `chunks`, one every `everyMs`; then stalls if `stall`. */
  function slowBody(chunks: string[], everyMs: number, stall = false) {
    return vi.fn((_url: URL, init?: RequestInit) => {
      const enc = new TextEncoder();
      let i = 0;
      let t: ReturnType<typeof setTimeout> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            c.error(new DOMException("aborted", "AbortError"));
          });
        },
        pull(c) {
          if (i === chunks.length) {
            if (!stall) c.close();
            return stall ? new Promise<void>(() => {}) : undefined;
          }
          return new Promise<void>((resolve) => {
            t = setTimeout(() => {
              c.enqueue(enc.encode(chunks[i++]));
              resolve();
            }, everyMs);
          });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
  }

  it("keeps a slow but progressing download alive past timeoutMs", async () => {
    vi.stubGlobal("fetch", slowBody(['{"messages":', "[1,2", ",3]", "}"], 4_000));
    const p = requestJson("https://h.example", "/v3/sessions/x/messages", { timeoutMs: 5_000, retries: 0 });
    await vi.advanceTimersByTimeAsync(16_000);
    await expect(p).resolves.toEqual({ messages: [1, 2, 3] });
    expect(tracer.recentSpans().at(-1)?.attributes).toMatchObject({
      "happy.http.headers_ms": 0, "happy.http.body_ms": 16_000, "happy.http.decoded_bytes": 20, "happy.http.attempt": 1,
    });
  });

  it("times out a body that stops making progress", async () => {
    vi.stubGlobal("fetch", slowBody(['{"messages":'], 1_000, true));
    const p = requestJson("https://h.example", "/v3/sessions/x/messages", { timeoutMs: 5_000, retries: 0 });
    const caught = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await caught).toBeInstanceOf(TimeoutError);
  });

  /** `/big` downloads one chunk every 4 s; anything else never answers. */
  function sharedLink(chunks: number) {
    const big = slowBody(["[1", ...Array<string>(chunks - 2).fill(",1"), "]"], 4_000);
    const hung = (_url: URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    vi.stubGlobal("fetch", (url: URL, init?: RequestInit) => (url.pathname === "/big" ? big : hung)(url, init));
  }

  it("does not give up on an answer queued behind another download", async () => {
    sharedLink(5);
    const big = requestJson("https://h.example", "/big", { timeoutMs: 5_000 });
    let failed = false;
    const queued = requestJson("https://h.example", "/small", { timeoutMs: 5_000, retries: 0 }).catch((e: unknown) => {
      failed = true;
      return e;
    });
    const elsewhere = requestJson("https://other.example", "/small", { timeoutMs: 5_000, retries: 0 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await elsewhere).toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(16_000);
    await big;
    expect(failed).toBe(false);
    // The link is silent now, so the usual timeout applies again.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await queued).toBeInstanceOf(TimeoutError);
  });

  it("gives up on a lost request even while others keep downloading", async () => {
    sharedLink(60);
    const big = requestJson("https://h.example", "/big", { timeoutMs: 5_000 });
    const lost = requestJson("https://h.example", "/small", { timeoutMs: 5_000, retries: 0 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(MAX_QUEUED_MS);
    expect(await lost).toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(240_000);
    await big;
  });

  it("retries a GET once after a timeout (rollout routed it to a dying pod)", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: URL, init?: RequestInit) => {
        calls++;
        if (calls > 1) return Promise.resolve(new Response(JSON.stringify({ ok: 2 }), { status: 200 }));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }),
    );
    const p = requestJson("https://h.example", "/v3/sessions/x/messages", { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(p).resolves.toEqual({ ok: 2 });
    expect(calls).toBe(2);
  });

  it("asks again soon for a lost read, then waits the full timeout", async () => {
    const started: number[] = [];
    const t0 = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: URL, init?: RequestInit) => {
        started.push(Date.now() - t0);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }),
    );
    const err = requestJson("https://h.example", "/v3/query/messages", { method: "POST", body: {}, retries: 1, retryAfterMs: 5_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_750);
    expect(started).toHaveLength(2);
    expect(started[1]).toBeLessThanOrEqual(5_750);
    let done = false;
    void err.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(19_000);
    expect(done).toBe(false); // a slow link's last attempt is not cut short
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await err).toBeInstanceOf(TimeoutError);

    // A write is never sent twice, nor given up on early.
    started.length = 0;
    const write = requestJson("https://h.example", "/v1/x", { body: {}, retryAfterMs: 5_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(started).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await write).toBeInstanceOf(TimeoutError);
    expect(started).toHaveLength(1);
  });

  it("retries a GET once on 503 but never a POST", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const get = requestJson("https://h.example", "/v1/machines").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await get).toBeInstanceOf(HttpError);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    await expect(requestJson("https://h.example", "/v1/x", { body: {} })).rejects.toBeInstanceOf(HttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry client errors", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestJson("https://h.example", "/v1/kv/a")).rejects.toBeInstanceOf(HttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("records HTTP errors with status code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 })));
    await expect(requestJson("https://h.example", "/v1/machines")).rejects.toBeInstanceOf(HttpError);
    const span = tracer.recentSpans().find((s) => s.name === "GET /v1/machines");
    expect(span?.status.code).toBe("error");
    expect(span?.attributes["http.response.status_code"]).toBe(500);
  });
});
