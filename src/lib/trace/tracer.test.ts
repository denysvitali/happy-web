import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeOtlpEndpoint } from "../config";
import { formatTraceparent, FrontendTracer, normalizeApiPath, nowMs } from "./tracer";

describe("FrontendTracer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("produces valid W3C traceparent headers and links parent/child spans", () => {
    const tr = new FrontendTracer({ serviceVersion: "abc1234", environment: "test" });
    const parent = tr.startSpan("sessions.sync", { attributes: { "happy.component": "sync" } });
    const child = tr.startSpan("GET /v2/sessions", { kind: "client", parent: parent.context });
    expect(formatTraceparent(child.context)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(child.context.traceId).toBe(parent.context.traceId);
    expect(child.parentSpanId).toBe(parent.context.spanId);
    expect(child.context.spanId).not.toBe(parent.context.spanId);
    child.setOk();
    child.end();
    parent.setOk();
    parent.end();

    const spans = tr.recentSpans();
    expect(spans).toHaveLength(2);
    expect(spans[0]!.parentSpanId).toBe(parent.context.spanId);
    expect(spans[0]!.status.code).toBe("ok");
    expect(spans[0]!.startTimeUnixNano).toMatch(/^\d{19}$/);
  });

  it("batches and exports OTLP/HTTP JSON with resource attributes, events and errors", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const tr = new FrontendTracer({
      endpoint: "https://otel.example/v1/traces",
      serviceName: "happy-web",
      serviceVersion: "v1",
      environment: "production",
      flushIntervalMs: 2_000,
    });

    const span = tr.startSpan("websocket.dial", {
      kind: "client",
      attributes: { "happy.component": "realtime", "happy.ws.attempt": 2, "happy.ws.connected_once": true },
    });
    span.addEvent("engine.open", { "happy.ws.delay_ms": 12.5 });
    span.recordError(new Error("timeout"));
    span.end();

    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://otel.example/v1/traces");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    const payload = JSON.parse(String(init.body)) as {
      resourceSpans: {
        resource: { attributes: { key: string; value: Record<string, unknown> }[] };
        scopeSpans: {
          scope: { name: string };
          spans: {
            name: string;
            kind: number;
            status: { code: number; message?: string };
            attributes: { key: string; value: Record<string, unknown> }[];
            events: { name: string }[];
          }[];
        }[];
      }[];
    };

    const resAttrs = Object.fromEntries(payload.resourceSpans[0]!.resource.attributes.map((a) => [a.key, a.value]));
    expect(resAttrs["service.name"]).toEqual({ stringValue: "happy-web" });
    expect(resAttrs["service.version"]).toEqual({ stringValue: "v1" });

    const exported = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(exported.name).toBe("websocket.dial");
    expect(exported.kind).toBe(3);
    expect(exported.status).toEqual({ code: 2, message: "timeout" });
    expect(exported.events.map((e) => e.name)).toEqual(["engine.open", "exception"]);
    const spanAttrs = Object.fromEntries(exported.attributes.map((a) => [a.key, a.value]));
    expect(spanAttrs["happy.ws.attempt"]).toEqual({ intValue: "2" });
    expect(spanAttrs["happy.ws.connected_once"]).toEqual({ boolValue: true });
  });

  it("backs off when the OTLP collector fails instead of spamming requests", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const tr = new FrontendTracer({
      endpoint: "https://otel.example/v1/traces",
      flushIntervalMs: 1_000,
    });
    tr.recordEvent("app.lifecycle", { "happy.lifecycle.event": "visible" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Another span during backoff should wait out the 5s backoff window.
    tr.recordEvent("app.lifecycle", { "happy.lifecycle.event": "focus" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a bounded ring buffer and formats a readable summary", () => {
    const tr = new FrontendTracer({ ringSize: 3 });
    for (let i = 0; i < 5; i++) tr.recordEvent(`ev.${i}`, { n: i });
    expect(tr.recentSpans().map((s) => s.name)).toEqual(["ev.2", "ev.3", "ev.4"]);
    expect(tr.summary()).toContain("ev.4");
  });
});

describe("normalizeApiPath", () => {
  it("collapses entity ids while keeping static segments", () => {
    expect(normalizeApiPath("/v2/sessions")).toBe("/v2/sessions");
    expect(normalizeApiPath("/v2/sessions/active")).toBe("/v2/sessions/active");
    expect(normalizeApiPath("/v1/sessions/c2ef783a6123/archive")).toBe("/v1/sessions/:id/archive");
    expect(normalizeApiPath("/v3/sessions/c2ef783a6123/messages")).toBe("/v3/sessions/:id/messages");
    expect(normalizeApiPath("/v3/sessions/s1/blobs/deadbeef")).toBe("/v3/sessions/:id/blobs/:id");
    expect(normalizeApiPath("/v1/machines/m-123")).toBe("/v1/machines/:id");
    expect(normalizeApiPath("/v1/kv/session-folders")).toBe("/v1/kv/session-folders");
    expect(normalizeApiPath("/v1/kv/read-state")).toBe("/v1/kv/read-state");
    expect(normalizeApiPath("/v1/kv/custom-key")).toBe("/v1/kv/:key");
  });
});

describe("normalizeOtlpEndpoint", () => {
  it("appends /v1/traces to base URLs and preserves explicit /v1/traces paths", () => {
    expect(normalizeOtlpEndpoint("https://otel.example")).toBe("https://otel.example/v1/traces");
    expect(normalizeOtlpEndpoint("https://otel.example/otlp/")).toBe("https://otel.example/otlp/v1/traces");
    expect(normalizeOtlpEndpoint("https://otel.example/v1/traces")).toBe("https://otel.example/v1/traces");
    expect(normalizeOtlpEndpoint("https://otel.example/custom", true)).toBe("https://otel.example/custom");
  });
});

describe("nowMs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("follows wall time when performance.now() paused during an iOS suspend", () => {
    let wall = 1_000_000;
    let perf = 500;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    vi.spyOn(performance, "now").mockImplementation(() => perf);
    expect(nowMs()).toBe(1_000_000);
    perf += 10.25;
    wall += 10;
    expect(nowMs()).toBeCloseTo(1_000_010.25); // sub-ms resolution kept
    wall += 30_000; // slept: the page's clock did not advance
    perf += 1;
    expect(nowMs()).toBe(wall);
  });
});
