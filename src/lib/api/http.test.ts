import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tracer } from "../trace/tracer";
import { HttpError, requestJson, TimeoutError } from "./http";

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
