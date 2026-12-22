import "fake-indexeddb/auto";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetDevice, saveCredentials } from "@/lib/auth/storage";
import { sessionsKey } from "@/lib/sync/account";
import { LISTED_KEY, Login } from "./login";

const mock = vi.hoisted(() => ({ accounts: [] as { token: string; running: number; starts: number; expire: () => void }[] }));
vi.mock("@/lib/config", () => ({ getServerUrl: () => "https://happy.test" }));
vi.mock("@/lib/sync/account", () => ({
  sessionsKey: ["sessions"],
  machinesKey: ["machines"],
  Account: class {
    running = 0;
    starts = 0;
    constructor(_url: string, readonly token: string, _keys: unknown, _qc: unknown, readonly expire: () => void) {
      mock.accounts.push(this);
    }
    folders = { stopCaching: () => undefined };
    start = () => void (this.running++, this.starts++);
    stop = () => void (this.running = 0);
    fetchSessions = () => Promise.resolve([{ id: this.token }]);
    fetchMachines = () => Promise.resolve([]);
  },
}));

const creds = (token: string) => ({ serverUrl: "https://happy.test", token, secret: new Uint8Array(32).fill(1) });
const link = (token: string) => ({ token, secret: new Uint8Array(32).fill(2) }) as unknown as Parameters<Login["completeLink"]>[0];
const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  mock.accounts.length = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await forgetDevice();
});

it("starts the stored account once and lists its sessions before anything renders", async () => {
  await saveCredentials(creds("a") as never);
  const qc = new QueryClient();
  const login = new Login(qc);
  await login.restore();
  await settle();
  expect(login.state.get().status).toBe("linked");
  expect(mock.accounts).toMatchObject([{ token: "a", running: 1, starts: 1 }]);
  expect(qc.getQueryData(sessionsKey)).toEqual([{ id: "a" }]);
  expect(localStorage.getItem(LISTED_KEY)).toBe("https://happy.test");
});

it("starts nothing without credentials, or with another server's", async () => {
  const login = new Login(new QueryClient());
  await login.restore();
  expect(login.state.get()).toEqual({ status: "unlinked" });
  await saveCredentials({ ...creds("a"), serverUrl: "https://other.test" } as never);
  await login.restore();
  expect(login.state.get()).toMatchObject({ status: "unlinked", note: expect.stringContaining("https://other.test") as string });
  expect(mock.accounts).toEqual([]);
});

it("returns to linking when the server denies a renewal", async () => {
  await saveCredentials(creds("a") as never);
  const qc = new QueryClient();
  const login = new Login(qc);
  await login.restore();
  await settle();
  mock.accounts[0]!.expire();
  expect(login.state.get()).toMatchObject({ status: "unlinked", note: expect.stringContaining("expired") as string });
  expect(mock.accounts[0]!.running).toBe(0);
  expect(qc.getQueryData(sessionsKey)).toBeUndefined();
  expect(localStorage.getItem(LISTED_KEY)).toBeNull();
});

it("never leaves two accounts running, and a replaced one cannot sign the new one out", async () => {
  const login = new Login(new QueryClient());
  await Promise.all([login.completeLink(link("a")), login.completeLink(link("b"))]);
  await login.completeLink(link("c"));
  const running = () => mock.accounts.filter((a) => a.running > 0).map((a) => a.token);
  expect(running()).toEqual(["c"]);
  expect(mock.accounts.every((a) => a.starts === 1)).toBe(true);
  mock.accounts[0]!.expire();
  expect(login.state.get().status).toBe("linked");
  await login.forget();
  expect(running()).toEqual([]);
  expect(login.state.get()).toEqual({ status: "unlinked" });
});
