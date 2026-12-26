// Lightweight OpenTelemetry-compatible frontend tracer with W3C traceparent
// propagation, OTLP/HTTP JSON export, and an in-memory diagnostic ring buffer.
//
// Security invariant: never attach tokens, secrets, ciphertext, or decrypted
// user/agent content to span names, attributes, or events.

export type AttrValue = string | number | boolean;
export type Attributes = Record<string, AttrValue | undefined>;
export type SpanKind = "internal" | "client";

export interface SpanContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
}

export interface SpanEvent {
  readonly name: string;
  readonly timeUnixNano: string;
  readonly attributes?: Readonly<Record<string, AttrValue>>;
}

export interface FinishedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly durationMs: number;
  readonly attributes: Readonly<Record<string, AttrValue>>;
  readonly events: readonly SpanEvent[];
  readonly status: { readonly code: "unset" | "ok" | "error"; readonly message?: string };
}

export interface StartSpanOptions {
  kind?: SpanKind | undefined;
  parent?: SpanContext | undefined;
  attributes?: Attributes | undefined;
}

export interface TracerConfig {
  endpoint?: string | undefined;
  serviceName?: string | undefined;
  serviceVersion?: string | undefined;
  environment?: string | undefined;
  flushIntervalMs?: number | undefined;
  maxBatchSize?: number | undefined;
  maxQueueSize?: number | undefined;
  ringSize?: number | undefined;
}

const DEFAULT_FLUSH_MS = 5_000;
const DEFAULT_BATCH_SIZE = 32;
const DEFAULT_MAX_QUEUE = 200;
const DEFAULT_RING_SIZE = 200;
const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;
const KEEPALIVE_MAX_BYTES = 50_000;

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  let nonZero = false;
  for (let attempt = 0; attempt < 4 && !nonZero; attempt++) {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 0) {
        nonZero = true;
        break;
      }
    }
  }
  if (!nonZero) bytes[byteCount - 1] = 1;
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Re-anchor when the high-resolution clock drifts this far from wall time. */
const CLOCK_RESYNC_MS = 50;
let perfEpochMs: number | undefined;

/** Wall-clock epoch milliseconds with sub-ms resolution. `performance.now()`
 * pauses while iOS suspends the page, so `timeOrigin + now()` falls behind
 * real time by every sleep (seen: 8 s after a few lock/unlock cycles),
 * misdating later spans and shortening any that cross a sleep. It is
 * re-anchored to `Date.now()` whenever the two disagree. */
export function nowMs(): number {
  const perf = globalThis.performance;
  const wall = Date.now();
  if (!perf || typeof perf.now !== "function") return wall;
  const p = perf.now();
  if (perfEpochMs === undefined || Math.abs(perfEpochMs + p - wall) > CLOCK_RESYNC_MS) perfEpochMs = wall - p;
  return perfEpochMs + p;
}

/** Exact decimal nanosecond timestamp string (avoids IEEE-754 precision loss). */
function msToUnixNano(ms: number): string {
  const us = Math.round(ms * 1000);
  return (BigInt(us) * 1000n).toString();
}

function cleanAttrs(attrs?: Attributes): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  if (!attrs) return out;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    out[k] = typeof v === "string" && v.length > 256 ? v.slice(0, 256) : v;
  }
  return out;
}

/** Formats a W3C Trace Context `traceparent` header value. */
export function formatTraceparent(ctx: SpanContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled ? "01" : "00"}`;
}

/** Collapses high-cardinality IDs in Happy API paths so span names stay bounded. */
export function normalizeApiPath(pathname: string): string {
  const parts = pathname.split("/");
  for (let i = 1; i < parts.length - 1; i++) {
    const seg = parts[i];
    const next = parts[i + 1];
    if (!next) continue;
    if (seg === "sessions") {
      if (next !== "active") parts[i + 1] = ":id";
    } else if (seg === "machines" || seg === "artifacts" || seg === "connect" || seg === "blobs") {
      parts[i + 1] = ":id";
    } else if (seg === "kv") {
      if (next !== "session-folders" && next !== "read-state") parts[i + 1] = ":key";
    } else if (seg === "access-keys") {
      parts[i + 1] = ":id";
      if (i + 2 < parts.length && parts[i + 2]) parts[i + 2] = ":id";
    }
  }
  return parts.join("/");
}

/** Short safe error message without stack or sensitive payloads. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 200);
  return String(err).slice(0, 200);
}

export function errorName(err: unknown): string {
  if (err instanceof Error) return err.name || "Error";
  return typeof err;
}

export class Span {
  readonly context: SpanContext;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly kind: SpanKind;
  private readonly startMs: number;
  private readonly attrs: Record<string, AttrValue>;
  private readonly events: SpanEvent[] = [];
  private status: { code: "unset" | "ok" | "error"; message?: string } = { code: "unset" };
  private ended = false;

  constructor(
    name: string,
    opts: StartSpanOptions,
    private readonly onEnd: (span: FinishedSpan) => void,
  ) {
    this.name = name;
    this.kind = opts.kind ?? "internal";
    this.parentSpanId = opts.parent?.spanId;
    this.context = {
      traceId: opts.parent?.traceId ?? randomHex(16),
      spanId: randomHex(8),
      sampled: opts.parent?.sampled ?? true,
    };
    this.startMs = nowMs();
    this.attrs = cleanAttrs(opts.attributes);
  }

  traceparent(): string {
    return formatTraceparent(this.context);
  }

  setAttribute(key: string, value: AttrValue | undefined): this {
    if (this.ended || value === undefined) return this;
    if (typeof value === "number" && !Number.isFinite(value)) return this;
    this.attrs[key] = typeof value === "string" && value.length > 256 ? value.slice(0, 256) : value;
    return this;
  }

  setAttributes(attrs: Attributes): this {
    if (this.ended) return this;
    Object.assign(this.attrs, cleanAttrs(attrs));
    return this;
  }

  addEvent(name: string, attrs?: Attributes): this {
    if (this.ended) return this;
    const cleaned = cleanAttrs(attrs);
    const ev: SpanEvent =
      Object.keys(cleaned).length > 0
        ? { name, timeUnixNano: msToUnixNano(nowMs()), attributes: cleaned }
        : { name, timeUnixNano: msToUnixNano(nowMs()) };
    this.events.push(ev);
    return this;
  }

  setOk(attrs?: Attributes): this {
    if (this.ended) return this;
    if (attrs) this.setAttributes(attrs);
    this.attrs["happy.outcome"] = "ok";
    this.status = { code: "ok" };
    return this;
  }

  recordError(err: unknown, attrs?: Attributes): this {
    if (this.ended) return this;
    if (attrs) this.setAttributes(attrs);
    const msg = errorMessage(err);
    const type = errorName(err);
    this.attrs["happy.outcome"] = "error";
    this.attrs["error.type"] = type;
    this.addEvent("exception", { "exception.type": type, "exception.message": msg });
    this.status = { code: "error", message: msg };
    return this;
  }

  end(attrs?: Attributes): FinishedSpan | null {
    if (this.ended) return null;
    if (attrs) this.setAttributes(attrs);
    this.ended = true;
    const endMs = Math.max(this.startMs, nowMs());
    const finished: FinishedSpan = {
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: msToUnixNano(this.startMs),
      endTimeUnixNano: msToUnixNano(endMs),
      durationMs: Math.round((endMs - this.startMs) * 100) / 100,
      attributes: { ...this.attrs },
      events: [...this.events],
      status: { ...this.status },
    };
    this.onEnd(finished);
    return finished;
  }
}

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

function encodeAttrValue(v: AttrValue): OtlpAnyValue {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (Number.isInteger(v)) return { intValue: String(v) };
  return { doubleValue: v };
}

function encodeAttributes(attrs: Readonly<Record<string, AttrValue>>): OtlpKeyValue[] {
  return Object.entries(attrs).map(([key, v]) => ({ key, value: encodeAttrValue(v) }));
}

function encodeOtlpPayload(spans: readonly FinishedSpan[], resourceAttrs: Readonly<Record<string, AttrValue>>, scopeVersion: string) {
  return {
    resourceSpans: [
      {
        resource: { attributes: encodeAttributes(resourceAttrs) },
        scopeSpans: [
          {
            scope: { name: "happy-web", version: scopeVersion },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind === "client" ? 3 : 1,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: encodeAttributes(s.attributes),
              events: s.events.map((e) => ({
                timeUnixNano: e.timeUnixNano,
                name: e.name,
                ...(e.attributes ? { attributes: encodeAttributes(e.attributes) } : {}),
              })),
              status:
                s.status.code === "error"
                  ? { code: 2, ...(s.status.message ? { message: s.status.message } : {}) }
                  : s.status.code === "ok"
                    ? { code: 1 }
                    : { code: 0 },
            })),
          },
        ],
      },
    ],
  };
}

export class FrontendTracer {
  private endpoint = "";
  private resourceAttrs: Record<string, AttrValue>;
  private scopeVersion: string;
  private flushIntervalMs: number;
  private maxBatchSize: number;
  private maxQueueSize: number;
  private ringSize: number;
  private readonly instanceId = crypto.randomUUID();
  private queue: FinishedSpan[] = [];
  private ring: FinishedSpan[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = 0;
  private nextAllowedExportAt = 0;
  private listenersAttached = false;

  constructor(cfg: TracerConfig = {}) {
    this.endpoint = cfg.endpoint ?? "";
    this.scopeVersion = cfg.serviceVersion ?? "dev";
    this.flushIntervalMs = cfg.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.maxBatchSize = cfg.maxBatchSize ?? DEFAULT_BATCH_SIZE;
    this.maxQueueSize = cfg.maxQueueSize ?? DEFAULT_MAX_QUEUE;
    this.ringSize = cfg.ringSize ?? DEFAULT_RING_SIZE;
    this.resourceAttrs = this.buildResourceAttrs(cfg);
  }

  private buildResourceAttrs(cfg: TracerConfig): Record<string, AttrValue> {
    return {
      "service.name": cfg.serviceName ?? "happy-web",
      "service.version": cfg.serviceVersion ?? this.scopeVersion,
      "service.instance.id": this.instanceId,
      "deployment.environment": cfg.environment ?? "production",
    };
  }

  configure(cfg: TracerConfig): void {
    if (cfg.endpoint !== undefined) this.endpoint = cfg.endpoint;
    if (cfg.serviceVersion !== undefined) this.scopeVersion = cfg.serviceVersion;
    if (cfg.flushIntervalMs !== undefined) this.flushIntervalMs = cfg.flushIntervalMs;
    if (cfg.maxBatchSize !== undefined) this.maxBatchSize = cfg.maxBatchSize;
    if (cfg.maxQueueSize !== undefined) this.maxQueueSize = cfg.maxQueueSize;
    if (cfg.ringSize !== undefined) this.ringSize = cfg.ringSize;
    this.resourceAttrs = this.buildResourceAttrs(cfg);
    this.backoffMs = 0;
    this.nextAllowedExportAt = 0;
    this.attachLifecycleFlush();
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  startSpan(name: string, opts: StartSpanOptions = {}): Span {
    return new Span(name, opts, (finished) => this.recordFinished(finished));
  }

  /** Convenience for a zero-duration lifecycle/point event span. */
  recordEvent(name: string, attributes?: Attributes, parent?: SpanContext): FinishedSpan | null {
    const span = this.startSpan(name, { kind: "internal", parent, attributes });
    span.setOk();
    return span.end();
  }

  async withSpan<T>(name: string, opts: StartSpanOptions, fn: (span: Span) => Promise<T>): Promise<T> {
    const span = this.startSpan(name, opts);
    try {
      const result = await fn(span);
      span.setOk();
      return result;
    } catch (err) {
      span.recordError(err);
      throw err;
    } finally {
      span.end();
    }
  }

  recentSpans(): readonly FinishedSpan[] {
    return this.ring;
  }

  clear(): void {
    this.ring = [];
    this.queue = [];
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  /** Compact human-readable summary of recent spans for DevTools / diagnostics. */
  summary(limit = 50): string {
    const slice = this.ring.slice(-limit);
    return slice
      .map((s) => {
        const ts = new Date(Number(BigInt(s.startTimeUnixNano) / 1_000_000n)).toISOString().slice(11, 23);
        const status = s.status.code === "error" ? ` ERR(${s.status.message ?? "error"})` : "";
        const attrs = Object.entries(s.attributes)
          .filter(([k]) => k !== "happy.outcome")
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(" ");
        return `${ts} [${s.durationMs.toFixed(1)}ms] ${s.name}${status}${attrs ? ` ${attrs}` : ""}`;
      })
      .join("\n");
  }

  async flush(keepalive = false): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.endpoint || this.queue.length === 0) return;
    if (!keepalive && Date.now() < this.nextAllowedExportAt) return;
    const batch = this.queue.splice(0, this.maxBatchSize);
    const body = JSON.stringify(encodeOtlpPayload(batch, this.resourceAttrs, this.scopeVersion));
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        priority: "low",
        keepalive: keepalive && body.length <= KEEPALIVE_MAX_BYTES,
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      if (!res.ok) throw new Error(`OTLP HTTP ${res.status}`);
      this.backoffMs = 0;
      this.nextAllowedExportAt = 0;
    } catch {
      // Back off on collector errors so a down or CORS-blocked collector never
      // degrades app responsiveness or spams network retries.
      this.backoffMs = this.backoffMs ? Math.min(this.backoffMs * 2, MAX_BACKOFF_MS) : MIN_BACKOFF_MS;
      this.nextAllowedExportAt = Date.now() + this.backoffMs;
    }
    if (this.queue.length > 0 && !keepalive) this.scheduleFlush();
  }

  private recordFinished(span: FinishedSpan): void {
    this.ring.push(span);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    if (!this.endpoint) return;
    this.queue.push(span);
    if (this.queue.length > this.maxQueueSize) {
      this.queue.splice(0, this.queue.length - this.maxQueueSize);
    }
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    } else {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    const delay = Math.max(this.flushIntervalMs, this.nextAllowedExportAt - Date.now());
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delay);
  }

  private attachLifecycleFlush(): void {
    if (this.listenersAttached || typeof globalThis.addEventListener !== "function") return;
    this.listenersAttached = true;
    globalThis.document?.addEventListener("visibilitychange", () => {
      if (globalThis.document.visibilityState === "hidden") void this.flush(true);
    });
    globalThis.addEventListener("pagehide", () => {
      void this.flush(true);
    });
  }
}

export const tracer = new FrontendTracer();

/** Installs the read-only DevTools handle (`window.__happyTrace`) and configures OTLP export. */
export function initTracing(cfg: TracerConfig): void {
  tracer.configure(cfg);
  const g = globalThis as typeof globalThis & {
    __happyTrace?: {
      spans: () => readonly FinishedSpan[];
      summary: (limit?: number) => string;
      flush: () => Promise<void>;
      endpoint: () => string;
    };
  };
  g.__happyTrace = {
    spans: () => tracer.recentSpans(),
    summary: (limit?: number) => tracer.summary(limit),
    flush: () => tracer.flush(),
    endpoint: () => tracer.getEndpoint(),
  };
}
