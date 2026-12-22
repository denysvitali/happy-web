// User-scoped socket.io connection (happy-cli-go internal/server/ws).
// Events are not trusted to be gapless: every (re)connect triggers an HTTP
// catch-up from the last seen seq, done by the caller in onConnect.
import type { SessionToken } from "../auth/sessionToken";
import { io, type Socket } from "socket.io-client";
import { ephemeral, metadataAck, rpcAck, updateBody, updateEnvelope, type Ephemeral, type MetadataAck, type UpdateBody } from "../api/schemas";
import { tracer, type Span } from "../trace/tracer";

export interface RealtimeHandlers {
  onUpdate(body: UpdateBody): void;
  onEphemeral(e: Ephemeral): void;
  onConnect(reconnect: boolean): void;
  onStatus(status: RealtimeStatus): void;
}

/** The socket cannot tell "device offline" from "server dropped us": being
 * offline is `navigator.onLine`'s call (see shell/connection.ts). */
export type RealtimeStatus = "connecting" | "online";

export interface NudgeOptions {
  /** Diagnostic reason recorded in traces (e.g. "visible", "online", "focus"). */
  reason?: string | undefined;
  /** Abort even a just-started dial (e.g. browser just returned online after being offline). */
  force?: boolean | undefined;
}

/** Backoff for fresh redials when socket.io gives up or a handshake stalls. */
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 10_000;
/** A socket that slept or changed networks still reads "connected" until the
 * engine's ping timeout (server: 15 s interval + 45 s grace = 60 s). Instead,
 * when nothing arrived for QUIET_MS (the server pings every 15 s) or the tab
 * wakes, an acked `ping` event must come back within PROBE_MS, else a fresh
 * socket is dialed. If quiet >= STALE_MS, the server has already dropped it,
 * so we skip the doomed probe and redial at once. */
const QUIET_MS = 20_000;
const STALE_MS = 55_000;
const PROBE_MS = 2_500;
const WATCHDOG_MS = 5_000;
/** Bound a single dial/namespace handshake (also catches a dropped Socket.IO
 * 40 CONNECT ack while engine.io keeps pinging). A healthy dial lands in well
 * under a second, even over Tailscale on a phone; one still pending after
 * DIAL_STALL_MIN_MS is almost always one iOS opened before its network/VPN
 * came back from sleep, and it never recovers. So it is replaced at once by a
 * fresh dial, and patience doubles per consecutive stall (slow links still
 * get through) up to DIAL_STALL_MAX_MS. socket.io's own timeout sits above
 * that so this deadline always decides. */
const DIAL_STALL_MIN_MS = 2_500;
const DIAL_STALL_MAX_MS = 10_000;
/** If a disconnected socket hasn't dialed or progressed in this long while
 * visible, tear it down and dial a fresh instance. */
const CONNECT_STUCK_MS = 10_000;
/** How long a call made during startup waits for the first connect. */
const FIRST_CONNECT_MS = 10_000;
/** Coalesce burst wake events (visibilitychange + focus + pageshow) so a
 * handshake that just started is not torn down mid-TLS/WS upgrade. */
const DIAL_GRACE_MS = 2_500;

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

function bareRpcMethod(method: string): string {
  const i = method.indexOf(":");
  return i >= 0 ? method.slice(i + 1) : method;
}

function browserVisibility(): string {
  return globalThis.document?.visibilityState ?? "unknown";
}

function browserOnline(): boolean {
  return globalThis.navigator?.onLine ?? true;
}

export class Realtime {
  private socket: Socket | null = null;
  private started = false;
  private connectedOnce = false;
  /** Calls made before the first connect; see `ready`. */
  private waiting = new Set<() => void>();
  /** Incremented on every new socket instance / stop; guards socket listeners. */
  private socketGen = 0;
  /** Incremented on every socket swap, disconnect, or stop; guards in-flight probes. */
  private probeGen = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private connectDeadline: ReturnType<typeof setTimeout> | undefined;
  private retryMs = RETRY_MIN_MS;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  /** Last packet or engine ping from the server while connected. */
  private heardAt = 0;
  /** When the current connection/reconnect attempt started. */
  private dialStartedAt = 0;
  /** When the handshake now in flight started; 0 while none is (e.g. socket.io
   * is waiting out its backoff after a failed dial). Only these are coalesced. */
  private handshakeAt = 0;
  private probing = false;
  private dialSpan: Span | null = null;
  private reconnectSpan: Span | null = null;
  private reconnectAttempts = 0;
  /** Consecutive dials that stalled past their deadline; scales the next deadline. */
  private stalls = 0;

  constructor(
    private readonly serverUrl: string,
    private readonly token: SessionToken,
    private readonly handlers: RealtimeHandlers,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.openSocket("initial");
    this.watchdog = setInterval(() => this.tickWatchdog(), WATCHDOG_MS);
  }

  /** Milliseconds since any server packet/ping arrived, or 0 if not yet connected. */
  quietMs(): number {
    return this.heardAt > 0 ? Math.max(0, Date.now() - this.heardAt) : 0;
  }

  /** The tab woke or the network changed: verify a "connected" socket is still
   * alive (redialing immediately if already past the server's ping window), or
   * expedite/rebuild a disconnected socket without aborting a just-started dial. */
  nudge(opts: NudgeOptions = {}): void {
    if (!this.started) return;
    const reason = opts.reason ?? "nudge";
    // A wake or network change is a fresh start: the next dial gets short patience again.
    this.stalls = 0;
    const socket = this.socket;
    if (!socket) {
      this.openSocket(reason);
      return;
    }
    if (socket.connected) {
      const quiet = this.quietMs();
      if (quiet >= STALE_MS) {
        this.redial(`${reason}_stale`);
      } else {
        void this.probe(reason);
      }
      return;
    }
    // Disconnected: reset manual backoff so recovery is immediate.
    this.retryMs = RETRY_MIN_MS;
    if (this.retryTimer !== undefined) {
      this.redial(`${reason}_retry`);
      return;
    }
    // Coalesce only onto a handshake actually in flight. A wake while socket.io
    // sits in backoff (iOS fails every dial instantly while the app is hidden,
    // pushing its delay to ~3-4 s) must dial now, not wait for that timer.
    if (!opts.force && this.handshakeAt > 0 && Date.now() - this.handshakeAt < DIAL_GRACE_MS) {
      this.reconnectSpan?.addEvent("nudge.coalesced", { "happy.ws.reason": reason });
      return;
    }
    this.redial(`${reason}_down`);
  }

  private tickWatchdog(): void {
    if (!this.started || globalThis.document?.visibilityState === "hidden") return;
    const socket = this.socket;
    if (!socket) {
      this.openSocket("watchdog_missing");
      return;
    }
    if (socket.connected) {
      const quiet = this.quietMs();
      if (quiet >= STALE_MS) {
        this.redial("watchdog_stale");
      } else if (quiet > QUIET_MS) {
        void this.probe("watchdog");
      }
      return;
    }
    // Disconnected while visible: recover if no manual retry is armed and the
    // socket has made no progress past CONNECT_STUCK_MS (e.g. timer frozen
    // during sleep or a silent engine close).
    if (this.retryTimer === undefined && Date.now() - this.dialStartedAt >= CONNECT_STUCK_MS) {
      this.redial("watchdog_stuck");
    }
  }

  private async probe(trigger: string): Promise<void> {
    const socket = this.socket;
    if (!socket?.connected || this.probing) return;
    const pg = this.probeGen;
    const sg = this.socketGen;
    this.probing = true;
    const span = tracer.startSpan("websocket.probe", {
      kind: "client",
      attributes: {
        "happy.component": "realtime",
        "happy.ws.trigger": trigger,
        "happy.ws.quiet_ms": this.quietMs(),
        "happy.ws.browser_online": browserOnline(),
        "happy.ws.visibility": browserVisibility(),
      },
    });
    try {
      await socket.timeout(PROBE_MS).emitWithAck("ping");
      if (this.socketGen === sg && this.probeGen === pg) {
        this.heardAt = Date.now();
        span.setOk();
      } else {
        span.setAttribute("happy.ws.stale_probe", true);
        span.setOk();
      }
    } catch (err) {
      // Only redial if this is still the exact same live connection generation.
      // If engine.io already detected ping timeout and fired `disconnect`
      // (advancing probeGen), let its reconnect proceed without killing it.
      if (this.socketGen === sg && this.probeGen === pg && this.socket === socket) {
        span.recordError(err, { "happy.ws.action": "redial" });
        this.redial("probe_timeout");
      } else {
        span.setAttribute("happy.ws.stale_probe", true);
        span.setAttribute("happy.outcome", "superseded");
      }
    } finally {
      if (this.socketGen === sg && this.probeGen === pg) this.probing = false;
      span.end();
    }
  }

  /** Tears down the current socket (and any stale manager/engine/buffers) and
   * opens a brand-new connection immediately. */
  private redial(reason: string): void {
    if (!this.started) return;
    this.beginReconnectSpan(reason);
    this.reconnectSpan?.addEvent("redial", { "happy.ws.reason": reason });
    this.openSocket(reason);
  }

  private openSocket(reason: string): void {
    this.teardownSocket("redial");
    const sg = ++this.socketGen;
    this.probeGen++;
    this.probing = false;
    this.dialStartedAt = Date.now();
    this.handshakeAt = this.dialStartedAt;
    this.handlers.onStatus("connecting");
    this.startDialSpan(reason, sg);

    const u = new URL(this.serverUrl);
    let handshakeToken: string | undefined;
    const socket = io(u.origin, {
      path: `${u.pathname.replace(/\/+$/, "")}/v1/updates`,
      auth: (send) => {
        void this.token.get().then((token) => {
          if (this.socketGen !== sg) return;
          handshakeToken = token;
          send({ token, clientType: "user-scoped" });
        }, () => {
          // The dial deadline will retry a transient renewal failure.
        });
      },
      transports: ["websocket"],
      forceNew: true,
      reconnection: true,
      reconnectionDelay: 300,
      reconnectionDelayMax: 3_000,
      randomizationFactor: 0.5,
      timeout: DIAL_STALL_MAX_MS + 2_000,
    });
    this.socket = socket;

    const heard = () => {
      if (this.socketGen !== sg) return;
      this.heardAt = Date.now();
    };
    socket.io?.on?.("ping", heard);
    socket.io?.on?.("packet", heard);
    socket.io?.on?.("open", () => {
      if (this.socketGen !== sg) return;
      this.dialSpan?.addEvent("engine.open");
    });
    socket.io?.on?.("reconnect_attempt", (attempt: unknown) => {
      if (this.socketGen !== sg) return;
      this.dialStartedAt = Date.now();
      this.handshakeAt = this.dialStartedAt;
      this.endDialSpanError("retry_superseded");
      this.startDialSpan("reconnect_attempt", sg, typeof attempt === "number" ? attempt : undefined);
      this.armConnectDeadline(sg);
    });

    socket.on("connect", () => {
      if (this.socketGen !== sg) return;
      clearTimeout(this.connectDeadline);
      this.connectDeadline = undefined;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.handshakeAt = 0;
      heard();
      this.retryMs = RETRY_MIN_MS;
      this.stalls = 0;
      this.probing = false;
      this.endDialSpanOk();
      this.endReconnectSpanOk();
      const reconnect = this.connectedOnce;
      this.connectedOnce = true;
      this.handlers.onStatus("online");
      this.handlers.onConnect(reconnect);
      this.releaseWaiting();
    });

    // socket.io gives up for good after a server-side disconnect or a
    // middleware rejection (`socket.active` false), e.g. a server rollout;
    // left alone the tab stays disconnected while HTTP keeps working.
    socket.on("disconnect", (disconnectReason?: unknown) => {
      if (this.socketGen !== sg) return;
      this.probeGen++;
      this.probing = false;
      const why = typeof disconnectReason === "string" && disconnectReason ? disconnectReason : "disconnect";
      this.beginReconnectSpan(why);
      this.reconnectSpan?.addEvent("socket.disconnect", { "happy.ws.disconnect_reason": why, "happy.ws.active": socket.active });
      this.retry(sg, why);
    });
    // Happy can reject the bearer after Socket.IO has emitted connect.
    socket.on("error", (error: { message?: string } | null) => {
      if (this.socketGen !== sg || error?.message !== "invalid authentication token" || !handshakeToken) return;
      void this.token.get(handshakeToken).catch(() => undefined);
    });
    socket.on("connect_error", (err?: unknown) => {
      if (this.socketGen !== sg) return;
      const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "connect_error";
      this.beginReconnectSpan("connect_error");
      this.endDialSpanError(msg);
      this.reconnectSpan?.addEvent("socket.connect_error", { "error.message": msg.slice(0, 120), "happy.ws.active": socket.active });
      this.retry(sg, "connect_error");
    });
    socket.on("update", (raw: unknown) => {
      if (this.socketGen !== sg) return;
      const env = updateEnvelope.safeParse(raw);
      const parsed = updateBody.safeParse(env.success ? env.data.body : raw);
      if (parsed.success) this.handlers.onUpdate(parsed.data);
    });
    socket.on("ephemeral", (raw: unknown) => {
      if (this.socketGen !== sg) return;
      const parsed = ephemeral.safeParse(raw);
      if (parsed.success) this.handlers.onEphemeral(parsed.data);
    });

    this.armConnectDeadline(sg);
  }

  private armConnectDeadline(sg: number): void {
    clearTimeout(this.connectDeadline);
    const patienceMs = Math.min(DIAL_STALL_MIN_MS * 2 ** this.stalls, DIAL_STALL_MAX_MS);
    this.connectDeadline = setTimeout(() => {
      this.connectDeadline = undefined;
      if (!this.started || this.socketGen !== sg) return;
      const socket = this.socket;
      if (!socket || socket.connected) return;
      this.stalls++;
      this.beginReconnectSpan("connect_timeout");
      this.endDialSpanError("connect deadline exceeded");
      this.reconnectSpan?.addEvent("connect.deadline_exceeded", {
        "happy.ws.patience_ms": patienceMs,
        "happy.ws.browser_online": browserOnline(),
        "happy.ws.visibility": browserVisibility(),
      });
      // A stalled dial never recovers; replace it now (the growing deadline bounds the rate).
      this.redial("dial_stalled");
    }, patienceMs);
  }

  private retry(sg: number, reason: string): void {
    if (this.socketGen !== sg) return;
    clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;
    this.handshakeAt = 0;
    this.handlers.onStatus("connecting");
    const socket = this.socket;
    if (!socket) return;
    if (socket.active) {
      // socket.io's own reconnection is running; keep dialStartedAt fresh so
      // the watchdog only steps in if socket.io itself stalls.
      this.dialStartedAt = Date.now();
      return;
    }
    this.scheduleFreshRetry(reason);
  }

  private scheduleFreshRetry(reason: string): void {
    clearTimeout(this.retryTimer);
    const delay = Math.round(this.retryMs * (0.5 + Math.random()));
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    this.reconnectSpan?.addEvent("retry.scheduled", { "happy.ws.delay_ms": delay, "happy.ws.reason": reason });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.started || this.socket?.connected) return;
      this.openSocket(`retry_${reason}`);
    }, delay);
  }

  private teardownSocket(abortReason: string): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;
    this.endDialSpanError(abortReason);
    const prev = this.socket;
    this.socket = null;
    if (prev) {
      prev.removeAllListeners();
      prev.io?.removeAllListeners?.();
      prev.disconnect();
    }
  }

  private beginReconnectSpan(reason: string): void {
    if (this.reconnectSpan) return;
    this.reconnectAttempts = 0;
    this.reconnectSpan = tracer.startSpan("websocket.reconnect", {
      kind: "internal",
      attributes: {
        "happy.component": "realtime",
        "happy.ws.reason": reason,
        "happy.ws.connected_once": this.connectedOnce,
        "happy.ws.browser_online": browserOnline(),
        "happy.ws.visibility": browserVisibility(),
      },
    });
  }

  private endReconnectSpanOk(): void {
    if (!this.reconnectSpan) return;
    this.reconnectSpan.setOk({
      "happy.ws.attempts": this.reconnectAttempts,
      "happy.ws.browser_online": browserOnline(),
      "happy.ws.visibility": browserVisibility(),
    });
    this.reconnectSpan.end();
    this.reconnectSpan = null;
    this.reconnectAttempts = 0;
  }

  private startDialSpan(reason: string, sg: number, ioAttempt?: number): void {
    this.reconnectAttempts++;
    this.dialSpan = tracer.startSpan("websocket.dial", {
      kind: "client",
      parent: this.reconnectSpan?.context,
      attributes: {
        "happy.component": "realtime",
        "happy.ws.reason": reason,
        "happy.ws.generation": sg,
        "happy.ws.attempt": ioAttempt ?? this.reconnectAttempts,
        "happy.ws.connected_once": this.connectedOnce,
        "happy.ws.browser_online": browserOnline(),
        "happy.ws.visibility": browserVisibility(),
      },
    });
  }

  private endDialSpanOk(): void {
    if (!this.dialSpan) return;
    this.dialSpan.setOk();
    this.dialSpan.end();
    this.dialSpan = null;
  }

  private endDialSpanError(message: string): void {
    if (!this.dialSpan) return;
    this.dialSpan.recordError(new Error(message));
    this.dialSpan.end();
    this.dialSpan = null;
  }

  stop(): void {
    this.started = false;
    this.socketGen++;
    this.probeGen++;
    this.probing = false;
    clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.teardownSocket("stopped");
    this.releaseWaiting();
    if (this.reconnectSpan) {
      this.reconnectSpan.recordError(new Error("stopped"));
      this.reconnectSpan.end();
      this.reconnectSpan = null;
    }
  }

  get connected(): boolean {
    return this.socket?.connected ?? false;
  }

  private releaseWaiting(): void {
    const waiting = this.waiting;
    this.waiting = new Set();
    for (const go of waiting) go();
  }

  /** The connected socket. The app is usable before its first connect, so a call
   * made that early waits for it; once a connection drops, calls fail at once
   * and their callers decide (retryTransient, an error the user can retry). */
  private async ready(): Promise<Socket> {
    if (this.started && !this.connectedOnce) {
      await new Promise<void>((resolve) => {
        const go = () => {
          clearTimeout(timer);
          this.waiting.delete(go);
          resolve();
        };
        const timer = setTimeout(go, FIRST_CONNECT_MS);
        this.waiting.add(go);
      });
    }
    if (!this.socket?.connected) throw new RpcError("not connected", "offline");
    return this.socket;
  }

  /** machine-update-metadata: compare-and-swap on the machine's encrypted
   * metadata. A mismatch carries the current ciphertext and version. */
  async updateMachineMetadata(machineId: string, metadata: string, expectedVersion: number): Promise<MetadataAck> {
    return tracer.withSpan(
      "websocket.machine_metadata",
      {
        kind: "client",
        attributes: {
          "happy.component": "realtime",
          "happy.machine.id": machineId,
          "happy.event": "machine-update-metadata",
        },
      },
      async (span) => {
        const socket = await this.ready();
        let raw: unknown;
        try {
          raw = await socket.timeout(10_000).emitWithAck("machine-update-metadata", { machineId, metadata, expectedVersion });
        } catch {
          throw new RpcError("timed out", "timeout");
        }
        const ack = metadataAck.safeParse(raw);
        if (!ack.success) throw new RpcError("malformed acknowledgment");
        span.setAttribute("happy.rpc.result", ack.data.result);
        return ack.data;
      },
    );
  }

  /** rpc-call: `method` is `<sessionId|machineId>:<name>`, params encrypted. */
  async rpc(method: string, encryptedParams: string, timeoutMs = 30_000): Promise<string> {
    const bare = bareRpcMethod(method);
    const requestId = `wrpc_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    return tracer.withSpan(
      `websocket.rpc ${bare}`,
      {
        kind: "client",
        attributes: {
          "happy.component": "realtime",
          "happy.rpc.method": bare,
          "happy.rpc.request_id": requestId,
        },
      },
      async (span) => {
        const socket = await this.ready();
        let raw: unknown;
        try {
          raw = await socket.timeout(timeoutMs).emitWithAck("rpc-call", { method, params: encryptedParams, requestId });
        } catch {
          throw new RpcError("RPC timed out", "timeout");
        }
        const ack = rpcAck.safeParse(raw);
        if (!ack.success) throw new RpcError("malformed RPC acknowledgment");
        if (ack.data.ok === false || ack.data.error) {
          if (ack.data.code) span.setAttribute("happy.rpc.code", ack.data.code);
          throw new RpcError(ack.data.error ?? "RPC failed", ack.data.code);
        }
        if (typeof ack.data.result !== "string" || !ack.data.result) throw new RpcError("empty RPC result");
        return ack.data.result;
      },
    );
  }
}
