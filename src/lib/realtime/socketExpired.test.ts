// The real socket.io client on a fake wire: what it does with a request sent
// after the server's ping window, before the timer noticed (a phone waking up).
import type * as SocketIo from "socket.io-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionToken } from "../auth/sessionToken";

const wire = vi.hoisted(() => ({ sent: [] as string[], dials: 0 }));

vi.mock("socket.io-client", async (importActual) => {
  const real = await importActual<typeof SocketIo>();
  class Wire extends real.WebSocket {
    override createSocket() {
      wire.dials++;
      const ws = {
        onopen: () => {},
        onmessage: (_: { data: string }) => {},
        close: () => {},
        send: (data: string) => {
          wire.sent.push(data);
          if (data.startsWith("40")) ws.onmessage({ data: `40{"sid":"s"}` });
        },
      };
      setTimeout(() => {
        ws.onopen();
        ws.onmessage({ data: `0{"sid":"e","upgrades":[],"pingInterval":15000,"pingTimeout":45000,"maxPayload":1000000}` });
      }, 1);
      return ws as never;
    }
  }
  return { ...real, io: (uri: string, opts: object) => real.io(uri, { ...opts, transports: [Wire] }) };
});

const { Realtime } = await import("./socket");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("fails a request at once when its socket turns out to be dead, instead of after its timeout", async () => {
  const token = new SessionToken("https://h.example", "t", vi.fn());
  const rt = new Realtime("https://h.example", token, { onUpdate: vi.fn(), onEphemeral: vi.fn(), onConnect: vi.fn(), onStatus: vi.fn() });
  rt.start();
  await vi.advanceTimersByTimeAsync(50);
  expect(rt.connected).toBe(true);

  vi.setSystemTime(Date.now() + 61_000); // asleep: the clock moved, no timer ran
  const failed = vi.fn();
  void rt.rpc("s1:bash", "x", 90_000).catch(failed);
  await vi.advanceTimersByTimeAsync(5);
  expect(wire.sent.some((m) => m.includes("rpc-call"))).toBe(false);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: "timeout" }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(rt.connected).toBe(true);
  expect(wire.dials).toBe(2);
  rt.stop();
});
