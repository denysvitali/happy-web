import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionToken } from "../auth/sessionToken";
import { tracer } from "../trace/tracer";

type Handler = (...a: unknown[]) => void;

interface FakeSocket {
  active: boolean;
  connected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  removeAllListeners: ReturnType<typeof vi.fn>;
  io: {
    on: (ev: string, fn: Handler) => void;
    removeAllListeners: ReturnType<typeof vi.fn>;
    fire: (ev: string, ...args: unknown[]) => void;
  };
  ack: (event: string, data?: unknown) => Promise<unknown>;
  fire: (ev: string, ...args: unknown[]) => void;
  opts: Record<string, unknown>;
}

const fake = vi.hoisted(() => ({
  sockets: [] as FakeSocket[],
  get latest(): FakeSocket {
    return this.sockets[this.sockets.length - 1]!;
  },
}));

vi.mock("socket.io-client", () => ({
  io: (_uri: string, opts: Record<string, unknown> = {}) => {
    const on = new Map<string, Handler>();
    const ioOn = new Map<string, Handler>();
    const s: FakeSocket = {
      active: true,
      connected: false,
      opts,
      connect: vi.fn(),
      removeAllListeners: vi.fn(() => on.clear()),
      disconnect: vi.fn(),
      io: {
        on: (ev: string, fn: Handler) => ioOn.set(ev, fn),
        removeAllListeners: vi.fn(() => ioOn.clear()),
        fire: (ev: string, ...args: unknown[]) => ioOn.get(ev)?.(...args),
      },
      ack: () => Promise.resolve({}),
      fire: (ev: string, ...args: unknown[]) => on.get(ev)?.(...args),
    };
    const wrapped = Object.assign(s, {
      on: (ev: string, fn: Handler) => {
        on.set(ev, fn);
        return wrapped;
      },
      timeout: () => ({ emitWithAck: (event: string, data?: unknown) => s.ack(event, data) }),
    });
    fake.sockets.push(s);
    return wrapped;
  },
}));

const { Realtime } = await import("./socket");

describe("Realtime reconnects", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fake.sockets.length = 0;
    tracer.clear();
  });
  afterEach(() => vi.useRealTimers());

  const start = () => {
    const onStatus = vi.fn();
    const onConnect = vi.fn();
    const token = new SessionToken("https://h.example", "t", vi.fn());
    const rt = new Realtime("https://h.example", token, { onUpdate: vi.fn(), onEphemeral: vi.fn(), onConnect, onStatus });
    rt.start();
    return { rt, token, onStatus, onConnect, s: fake.latest };
  };

  const connect = (s: FakeSocket) => {
    s.connected = true;
    s.fire("connect");
  };

  it("renews a rejected handshake and reads the current bearer on every reconnect", async () => {
    const { s, token } = start();
    const get = vi.spyOn(token, "get").mockResolvedValueOnce("old").mockResolvedValue("new");
    const auth = s.opts.auth as (send: (data: unknown) => void) => void;
    const send = vi.fn();
    auth(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledWith({ token: "old", clientType: "user-scoped" });
    connect(s);
    s.fire("error", { message: "invalid authentication token" });
    expect(get).toHaveBeenCalledWith("old");
    auth(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenLastCalledWith({ token: "new", clientType: "user-scoped" });
  });

  it("opens fresh sockets with forceNew so no stale Manager state leaks", () => {
    const { s } = start();
    expect(s.opts.forceNew).toBe(true);
  });

  it("retries with a fresh socket after a server-side disconnect socket.io gave up on", () => {
    const { s, onStatus } = start();
    connect(s);
    s.connected = false;
    s.active = false;
    s.fire("disconnect", "io server disconnect");
    expect(onStatus).toHaveBeenLastCalledWith("connecting");
    vi.advanceTimersByTime(1_000);
    expect(fake.sockets).toHaveLength(2);
    expect(s.disconnect).toHaveBeenCalled();
  });

  const failDial = () => fake.latest.fire("connect_error", new Error("websocket error"));
  /** Runs until the next dial starts; returns how long that took. */
  const untilNextDial = () => {
    const n = fake.sockets.length;
    const from = Date.now();
    while (fake.sockets.length === n) vi.advanceTimersByTime(50);
    return Date.now() - from;
  };

  it("is the only dialer: never two dials at once, capped and jittered in the foreground", () => {
    const { s } = start();
    expect(s.opts.reconnection).toBe(false);
    connect(s);
    s.connected = false;
    s.fire("disconnect", "transport close");
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      waits.push(untilNextDial());
      expect(fake.sockets.slice(0, -1).every((x) => x.disconnect.mock.calls.length > 0)).toBe(true);
      failDial();
    }
    expect(waits[0]).toBeLessThanOrEqual(500);
    expect(Math.max(...waits)).toBeLessThanOrEqual(4_550);
    expect(new Set(waits.slice(5)).size).toBeGreaterThan(1);
  });

  it("dials rarely while hidden, and at once when shown again", () => {
    const visibility = { visibilityState: "hidden" };
    vi.stubGlobal("document", visibility);
    try {
      const { rt } = start();
      for (let i = 0; i < 12; i++) {
        failDial();
        untilNextDial();
      }
      failDial();
      expect(untilNextDial()).toBeGreaterThanOrEqual(15_000);
      // A stalled dial waits its turn too, and is closed meanwhile.
      const stalled = fake.latest;
      vi.advanceTimersByTime(10_000);
      expect(stalled.disconnect).toHaveBeenCalled();
      expect(fake.latest).toBe(stalled);
      visibility.visibilityState = "visible";
      rt.nudge({ reason: "visible" });
      expect(fake.latest).not.toBe(stalled);
      // The long backoff is forgotten.
      failDial();
      expect(untilNextDial()).toBeLessThanOrEqual(500);
      rt.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a wake holds the dial it joins to the short patience", () => {
    const { rt } = start();
    vi.advanceTimersByTime(12_500); // three stalls: this dial may take 10 s
    expect(fake.sockets).toHaveLength(4);
    vi.advanceTimersByTime(1_000);
    rt.nudge({ reason: "visible" });
    expect(fake.sockets).toHaveLength(4);
    vi.advanceTimersByTime(1_500);
    expect(fake.sockets).toHaveLength(5);
  });

  it("backs off after one hidden stall and counts only visible reconnect time", () => {
    const visibility = { visibilityState: "hidden" };
    vi.stubGlobal("document", visibility);
    try {
      const { rt, s } = start();
      connect(s);
      s.connected = false;
      s.fire("disconnect", "transport close");
      vi.advanceTimersByTime(12_000);
      expect(fake.sockets).toHaveLength(2);
      visibility.visibilityState = "visible";
      rt.visibilityChanged();
      rt.nudge({ reason: "visible" });
      expect(fake.sockets).toHaveLength(3);
      vi.advanceTimersByTime(85);
      connect(fake.latest);
      const span = tracer.recentSpans().find((sp) => sp.name === "websocket.reconnect");
      expect(span?.attributes).toMatchObject({
        "happy.ws.start_visibility": "hidden", "happy.ws.visibility": "visible", "happy.ws.visible_wait_ms": 85,
      });
      rt.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not spend the foreground dial grace waiting on an invisible attempt", () => {
    const visibility = { visibilityState: "hidden" };
    vi.stubGlobal("document", visibility);
    try {
      const { rt } = start();
      vi.advanceTimersByTime(200);
      visibility.visibilityState = "visible";
      rt.nudge({ reason: "visible" });
      rt.nudge({ reason: "focus" });
      expect(fake.sockets).toHaveLength(2);
      rt.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not count a dial replaced on purpose as failed", () => {
    const { rt } = start();
    rt.nudge({ reason: "online", force: true });
    const dial = tracer.recentSpans().find((sp) => sp.name === "websocket.dial");
    expect(dial?.attributes["happy.outcome"]).toBe("superseded");
    expect(dial?.status.code).not.toBe("error");
  });

  it("recovers when Engine.IO opens and keeps pinging but Socket.IO CONNECT never acks", () => {
    const { s } = start();
    // Engine.IO opens and server keeps pinging, but socket.on("connect") never fires.
    s.io.fire("open");
    s.io.fire("ping");
    vi.advanceTimersByTime(2_500);
    // Connect deadline tears down the half-open socket and dials a fresh one at once.
    expect(s.disconnect).toHaveBeenCalled();
    expect(fake.sockets).toHaveLength(2);
  });

  it("replaces stalled dials at once with growing patience, reset by a connect or wake", () => {
    const { rt, s } = start();
    vi.advanceTimersByTime(2_500);
    expect(fake.sockets).toHaveLength(2); // stall 1: 2.5 s
    vi.advanceTimersByTime(4_999);
    expect(fake.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(3); // stall 2: 5 s
    vi.advanceTimersByTime(5_000);
    expect(fake.sockets).toHaveLength(4); // stall 3: the usual cap
    vi.advanceTimersByTime(9_999);
    expect(fake.sockets).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(fake.sockets).toHaveLength(5); // stall 4: 10 s, for very slow links
    expect(s.disconnect).toHaveBeenCalled();
    // A wake restores short patience for the next dial.
    rt.nudge({ reason: "visible", force: true });
    expect(fake.sockets).toHaveLength(6);
    vi.advanceTimersByTime(2_500);
    expect(fake.sockets).toHaveLength(7);
    // So does a successful connect.
    connect(fake.latest);
    fake.latest.connected = false;
    fake.latest.fire("disconnect", "transport close");
    untilNextDial();
    expect(fake.sockets).toHaveLength(8);
    vi.advanceTimersByTime(2_500);
    expect(fake.sockets).toHaveLength(9);
  });

  it("nudge redials immediately when past the server's ping timeout without waiting for a probe", () => {
    const { s, rt } = start();
    connect(s);
    // Sleep 90s while socket still falsely reports connected.
    vi.advanceTimersByTime(90_000);
    // Even if watchdog hasn't fired (e.g. tab was hidden), let's test direct nudge on a fresh connected socket:
    const s2 = fake.latest;
    connect(s2);
    const ackSpy = vi.fn(() => new Promise(() => undefined));
    s2.ack = ackSpy;
    vi.setSystemTime(Date.now() + 60_000);
    rt.nudge({ reason: "visible" });
    expect(ackSpy).not.toHaveBeenCalled();
    expect(fake.sockets.length).toBeGreaterThan(1);
    expect(fake.latest).not.toBe(s2);
  });

  it("a wake dials at once while the backoff after a failed dial runs", () => {
    const { rt } = start();
    failDial(); // iOS fails every dial of a hidden app instantly
    vi.advanceTimersByTime(100);
    rt.nudge({ reason: "visible" });
    expect(fake.sockets).toHaveLength(2);
  });

  it("coalesces burst nudges while a fresh dial is in flight unless forced", () => {
    const { rt } = start();
    expect(fake.sockets).toHaveLength(1);
    vi.advanceTimersByTime(200);
    rt.nudge({ reason: "focus" });
    expect(fake.sockets).toHaveLength(1);
    // A forced nudge (e.g. browser came back online) still replaces it immediately.
    rt.nudge({ reason: "online", force: true });
    expect(fake.sockets).toHaveLength(2);
  });

  it("does not let a stale probe timeout kill a newer reconnect", async () => {
    const { s, rt } = start();
    connect(s);
    let rejectProbe!: (e: Error) => void;
    s.ack = () =>
      new Promise((_resolve, reject) => {
        rejectProbe = reject;
      });
    rt.nudge({ reason: "visible" });
    // Engine detects ping timeout on next tick and fires disconnect -> reconnects cleanly.
    s.connected = false;
    s.fire("disconnect", "ping timeout");
    untilNextDial();
    const fresh = fake.latest;
    connect(fresh);
    // Now the stale probe from before the disconnect rejects.
    rejectProbe(new Error("operation has timed out"));
    await Promise.resolve();
    await Promise.resolve();
    // The healthy reconnected socket must NOT have been torn down.
    expect(fake.latest).toBe(fresh);
    expect(fresh.disconnect).not.toHaveBeenCalled();
  });

  it("nudge keeps a connected socket that answers the probe", async () => {
    const { s, rt } = start();
    connect(s);
    rt.nudge({ reason: "visible" });
    await Promise.resolve();
    await Promise.resolve();
    expect(s.disconnect).not.toHaveBeenCalled();
    expect(fake.sockets).toHaveLength(1);
  });

  it("redials a 'connected' socket whose probe goes unanswered", async () => {
    const { s, rt, onStatus } = start();
    connect(s);
    s.ack = () => Promise.reject(new Error("operation has timed out"));
    rt.nudge({ reason: "visible" });
    await Promise.resolve();
    await Promise.resolve();
    expect(onStatus).toHaveBeenLastCalledWith("connecting");
    expect(s.disconnect).toHaveBeenCalledOnce();
    expect(fake.sockets).toHaveLength(2);
  });

  it("links server routing to this RPC without recording the target or payload", async () => {
    const { rt, s } = start();
    connect(s);
    const ack = vi.fn(async () => ({ ok: true, result: "sealed" }));
    s.ack = ack;
    await rt.rpc("private-session:readFileRange", "ciphertext");
    const span = tracer.recentSpans().at(-1)!;
    expect(ack).toHaveBeenCalledWith("rpc-call", expect.objectContaining({ traceparent: `00-${span.traceId}-${span.spanId}-01` }));
    expect(span.attributes).toMatchObject({ "happy.rpc.method": "readFileRange", "happy.rpc.request_bytes": 10, "happy.rpc.response_bytes": 6 });
    expect(JSON.stringify(span)).not.toMatch(/private-session|ciphertext|sealed/);
  });

  describe("a call before the first connect", () => {
    it("waits for it", async () => {
      const { rt, s } = start();
      s.ack = () => Promise.resolve({ ok: true, result: "sealed" });
      const call = rt.rpc("s1:listDirectory", "params");
      await vi.advanceTimersByTimeAsync(2_000);
      connect(s);
      await expect(call).resolves.toBe("sealed");
    });

    it("fails when none comes in time, or on stop", async () => {
      const { rt } = start();
      const late = expect(rt.rpc("s1:listDirectory", "params")).rejects.toThrow("not connected");
      await vi.advanceTimersByTimeAsync(10_000);
      await late;
      const stopped = expect(rt.rpc("s1:listDirectory", "params")).rejects.toThrow("not connected");
      rt.stop();
      await stopped;
    });

    it("but fails at once when an established connection is down", async () => {
      const { rt, s } = start();
      connect(s);
      s.connected = false;
      await expect(rt.rpc("s1:listDirectory", "params")).rejects.toThrow("not connected");
    });
  });

  it("records websocket.dial and websocket.reconnect trace spans across an outage", () => {
    const { s } = start();
    connect(s);
    s.connected = false;
    s.active = false;
    s.fire("disconnect", "transport close");
    vi.advanceTimersByTime(1_000);
    connect(fake.latest);

    const names = tracer.recentSpans().map((sp) => sp.name);
    expect(names).toContain("websocket.dial");
    expect(names).toContain("websocket.reconnect");
    const rec = tracer.recentSpans().find((sp) => sp.name === "websocket.reconnect");
    expect(rec?.status.code).toBe("ok");
  });
});
