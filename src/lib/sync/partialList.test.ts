// A long cached list is shown in two steps. In between, everything that
// reasons about all sessions must see no list at all, never a part of one.
import "fake-indexeddb/auto";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveViews, rowsOf } from "@/components/sessions/useSessionViews";
import type { SessionRow, UpdateBody } from "../api/schemas";
import { decodeBase64, encodeBase64 } from "../crypto/base64";
import { deriveAccountKeys } from "../crypto/keys";
import { decryptLegacyJson, encryptLegacyJson } from "../crypto/primitives";
import { Account, sessionsKey, type SessionItem } from "./account";
import { inboxBadge } from "./inbox";
import type { ReadDoc } from "./readSync";

const N = 400;
/** s0 to s9 are current; the rest is the archive. */
const LIVE = 10;
const secret = new Uint8Array(32).fill(7);
const keys = await deriveAccountKeys(secret);
const seal = (v: unknown) => encodeBase64(encryptLegacyJson(v, secret));
const all = Array.from({ length: N }, (_, i) => `s${i}`);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function server() {
  const rows: SessionRow[] = all.map((id, i) => ({
    id, seq: 1, metadataVersion: 1, agentState: null, agentStateVersion: 0, dataEncryptionKey: null, active: i < LIVE, archived: i >= LIVE, lifecycleStateCleartext: "",
    activeAt: 1, createdAt: 1, updatedAt: 9000 - i, lastSeq: 5,
    metadata: seal({ name: `Name ${i}`, inbox: i % 100 === 1 ? [{ id: `m${i}`, kind: "question", subject: "?", createdAt: 1 }] : undefined }),
  }));
  const kv = new Map<string, { value: string; version: number }>();
  const api = {
    listSessions: async (o: { changedSince?: number } = {}) => rows.filter((r) => o.changedSince === undefined || r.updatedAt > o.changedSince),
    listActiveSessions: async () => [],
    listSessionIds: async () => rows.map((r) => ({ ...r, metadata: "" })),
    getSession: async (id: string) => rows.find((r) => r.id === id) ?? Promise.reject(new Error("404")),
    readPages: async () => undefined,
    archiveSession: async () => undefined,
    deleteSession: async (id: string) => void rows.splice(rows.findIndex((r) => r.id === id), 1),
    getKv: async (k: string) => kv.get(k) ?? null,
    putKv: async (k: string, value: string, version: number) => {
      const cur = kv.get(k)?.version ?? -1;
      if (cur !== version) return { ok: false, value: kv.get(k)!.value, version: cur };
      kv.set(k, { value, version: cur + 1 });
      return { ok: true, version: cur + 1 };
    },
  };
  const marks = (doc: ReadDoc) => kv.set("read-state", { value: seal({ v: 1, ...doc }), version: 0 });
  const readState = () => decryptLegacyJson(decodeBase64(kv.get("read-state")!.value), secret) as ReadDoc;
  return { rows, api, marks, readState };
}

type Private = {
  onUpdate(b: UpdateBody): Promise<void>;
  saveList(): void;
  reads: { load(): Promise<void>; flush(): Promise<void>; recentSince: number };
  listCache: { load(): Promise<unknown>; loadEarly(f: (b: Uint8Array) => string[]): Promise<{ rows: SessionRow[] } | null> };
};

/** Writes the marks, then folds them into the entry `readState` reads. */
async function writeMarks(reads: Private["reads"]) {
  await reads.flush();
  reads.recentSince = 1; // they have waited long enough
  await reads.flush();
}

function open(s: ReturnType<typeof server>) {
  const qc = new QueryClient();
  const account = new Account("https://happy.test", "token", keys, qc);
  Object.assign(account.api, s.api);
  return { account, qc, priv: account as unknown as Private, list: () => qc.getQueryData<SessionItem[]>(sessionsKey) };
}

/** A browser that has listed everything, reopened and stopped halfway. */
async function halfway(s = server()) {
  const first = open(s);
  first.qc.setQueryData(sessionsKey, await first.account.fetchSessions());
  await vi.waitFor(async () => expect((await first.priv.listCache.loadEarly((b) => decryptLegacyJson(b, secret) as string[]))?.rows).toHaveLength(LIVE));
  const b = open(s);
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const load = b.priv.listCache.load.bind(b.priv.listCache);
  b.priv.listCache.load = async () => (await gate, load());
  const synced = b.account.fetchSessions().then((l) => b.qc.setQueryData(sessionsKey, l));
  await vi.waitFor(() => expect(b.account.partial.get()?.current).toHaveLength(LIVE));
  return { ...b, server: s, finish: async () => (release(), await synced, b.list()!) };
}

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => undefined, removeEventListener: () => undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
  indexedDB.deleteDatabase("happy-web");
});

describe("a partial list", () => {
  it("is not the list: the query stays empty until every session is known", async () => {
    const h = await halfway();
    expect(h.list()).toBeUndefined();
    expect(h.account.partial.get()!.current!.map((s) => s.meta.name).sort()).toEqual(all.slice(0, LIVE).map((_, i) => `Name ${i}`));
    expect(await h.finish()).toHaveLength(N);
    h.account.findSession("s0");
    expect(h.account.partial.get()).toBeUndefined();
  });

  it("never prunes read marks of sessions it lacks", async () => {
    const s = server();
    const seen = Object.fromEntries(all.map((id) => [id, 3]));
    const inbox = { "s301/m301": { read: true, at: 5 } };
    s.marks({ seen, inbox });
    const h = await halfway(s);
    await h.priv.reads.load();
    h.account.unread.markSeen("s0", 5);
    h.account.inbox.setDone("s1/m1", true);
    await writeMarks(h.priv.reads);
    expect(s.readState().seen).toEqual({ ...seen, s0: 5 });
    expect(Object.keys(s.readState().inbox).sort()).toEqual(["s1/m1", "s301/m301"]);
    // Nor does the whole list, which has them all; only a deleted session's go.
    await h.finish();
    s.rows.splice(200, 1);
    h.qc.setQueryData(sessionsKey, h.list()!.filter((x) => x.id !== "s200"));
    h.account.unread.markSeen("s1", 5);
    await writeMarks(h.priv.reads);
    expect(Object.keys(s.readState().seen).sort()).toEqual(all.filter((id) => id !== "s200").sort());
  });

  it("sets no unread baseline in a fresh browser", async () => {
    const h = await halfway();
    localStorage.removeItem("happy.seen:https://happy.test");
    const fresh = await halfway(h.server);
    await fresh.priv.reads.load();
    await tick(20);
    expect(fresh.account.unread.snapshot()).toEqual({});
    await fresh.finish();
    await vi.waitFor(() => expect(Object.keys(fresh.account.unread.snapshot())).toHaveLength(N));
    expect(fresh.account.unread.labels.get().size).toBe(0);
  });

  it("gives the views no counts, only early rows", async () => {
    const h = await halfway();
    const live = new LiveViews(h.account, h.qc);
    const part = live.get();
    expect(part).toMatchObject({ loaded: false, views: [], layout: [], inbox: [] });
    expect(rowsOf(part).views).toHaveLength(LIVE);
    expect(inboxBadge(part.inbox, h.account.inbox.states.get())).toEqual({ waiting: 0, news: 0 });
    await h.finish();
    const whole = live.get();
    expect(whole.loaded).toBe(true);
    expect(whole.early).toBeUndefined();
    expect(rowsOf(whole).views).toHaveLength(N);
    expect(rowsOf(whole).views.filter((v) => v.item.archived)).toHaveLength(N - LIVE);
    expect(whole.inbox.length).toBeGreaterThan(0);
  });

  it("is never saved over the cache", async () => {
    const h = await halfway();
    h.priv.saveList(); // as hiding the tab does
    await h.account.editSession("s1", (s) => ({ ...s, lastSeq: 9 }));
    h.priv.saveList();
    await tick(30);
    expect(((await open(h.server).priv.listCache.load()) as { rows: Map<string, unknown> }).rows.size).toBe(N);
  });

  it("deletes only what was deleted, and that for good", async () => {
    const h = await halfway();
    const folder = { folders: { f: { name: "F", parent: null, anchor: null } }, sessions: { s0: "f", s300: "f" } };
    await h.account.folders.update((d) => void Object.assign(d, structuredClone(folder)));
    const putBack = await h.account.unlistSession("s2");
    expect(h.account.findSession("s2")).toBeUndefined();
    putBack(); // the server refused
    await h.account.deleteSession(h.account.findSession("s0")!);
    await h.priv.onUpdate({ t: "delete-session", sid: "s399" } as UpdateBody);
    h.server.rows.pop();
    await vi.waitFor(() => expect(h.account.folders.state.get().doc.sessions).toEqual({ s300: "f" }));
    const list = await h.finish();
    expect(list.map((s) => s.id).sort()).toEqual(all.filter((id) => id !== "s0" && id !== "s399").sort());
  });

  it("keeps what happens meanwhile, to sessions it has and lacks", async () => {
    const h = await halfway();
    await h.account.editSession("s3", (s) => ({ ...s, archived: true }));
    h.server.rows[3]!.archived = true;
    await h.priv.onUpdate({ t: "archive-session", sid: "s350", archived: false } as UpdateBody);
    h.server.rows[350]!.archived = false;
    expect(h.account.findSession("s3")?.archived).toBe(true);
    const by = new Map((await h.finish()).map((s) => [s.id, s]));
    expect(by.get("s3")?.archived).toBe(true);
    expect(by.get("s350")?.archived).toBe(false);
  });

  it("opens an old session at once, from the cache or the server", async () => {
    const h = await halfway();
    await h.account.openEarly("s333");
    const s = h.account.partial.get()!.opened[0]!;
    expect(s).toMatchObject({ id: "s333", archived: true, meta: { name: "Name 333" } });
    expect(h.account.partial.get()!.current).toHaveLength(LIVE); // it joins no list
    h.server.rows.push({ ...h.server.rows[5]!, id: "brand-new" });
    await h.account.openEarly("brand-new");
    expect(h.account.findSession("brand-new")?.meta.name).toBe("Name 5");
    await h.account.openEarly("nowhere");
    expect(h.account.findSession("nowhere")).toBeUndefined();
    const list = await h.finish();
    expect(list.filter((x) => x.id === "s333")).toHaveLength(1);
    expect(list.some((x) => x.id === "brand-new")).toBe(true);
  });

  it("gives way to the server's list when the rest of the cache cannot be read", async () => {
    const h = await halfway();
    const b = open(h.server);
    b.priv.listCache.load = async () => null;
    b.qc.setQueryData(sessionsKey, await b.account.fetchSessions());
    expect(b.list()).toHaveLength(N);
    expect(b.account.findSession("s399")).toBeDefined();
    expect(b.account.partial.get()).toBeUndefined();
  });

  it("puts nothing into the list of the account that follows", async () => {
    vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined });
    const h = await halfway();
    h.account.stop();
    h.qc.clear();
    const write = vi.spyOn(h.qc, "setQueryData");
    await h.finish();
    expect(write).toHaveBeenCalledTimes(1); // this test's own, with what the fetch returned
  });
});
