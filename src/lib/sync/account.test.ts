import "fake-indexeddb/auto";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ephemeral, SessionRow, UpdateBody } from "../api/schemas";
import { forgetDevice } from "../auth/storage";
import { concatBytes, encodeBase64 } from "../crypto/base64";
import { deriveAccountKeys, type AccountKeys } from "../crypto/keys";
import { encryptDataKeyJson, encryptForPublicKey, importAesKey, randomBytes } from "../crypto/primitives";
import { Account, sessionsKey, type SessionItem } from "./account";

const reply = (text: string) => ({ role: "agent", content: { type: "output", data: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } } } });

/** An account whose server lists `n` data-key sessions. */
async function setup(n: number) {
  const keys: AccountKeys = await deriveAccountKeys(new Uint8Array(32).fill(7));
  const sealers = new Map<string, (v: unknown) => Promise<string>>();
  const rows: SessionRow[] = [];
  for (let i = 0; i < n; i++) {
    const raw = randomBytes(32);
    const aes = await importAesKey(raw);
    const seal = async (v: unknown) => encodeBase64(await encryptDataKeyJson(v, aes));
    sealers.set(`s${i}`, seal);
    rows.push({
      id: `s${i}`, seq: 1, metadata: await seal({ name: `Secret name ${i}` }), metadataVersion: 1, agentState: null, agentStateVersion: 0,
      dataEncryptionKey: encodeBase64(concatBytes(new Uint8Array([0]), encryptForPublicKey(raw, keys.content.publicKey))),
      active: true, archived: false, lifecycleStateCleartext: "", activeAt: 1, createdAt: 1, updatedAt: 1000 + i,
    });
  }
  const open = () => {
    const qc = new QueryClient();
    const account = new Account("http://server", "token", keys, qc);
    const api = account.api as unknown as Record<string, unknown>;
    api.listSessions = async (o: { changedSince?: number } = {}) => rows.filter((r) => o.changedSince === undefined || r.updatedAt > o.changedSince);
    api.listActiveSessions = async () => [];
    api.listSessionIds = async () => rows;
    const priv = account as unknown as { onUpdate(b: UpdateBody): Promise<void>; onEphemeral(e: Ephemeral): void };
    return { account, qc, priv, refresh: async () => qc.setQueryData(sessionsKey, await account.fetchSessions())!, list: () => qc.getQueryData<SessionItem[]>(sessionsKey)! };
  };
  return { rows, seal: (id: string, v: unknown) => sealers.get(id)!(v), open };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  // Saves run in the background: let them end, or they land in the next test's cache.
  await new Promise((r) => setTimeout(r, 20));
  await forgetDevice();
});

describe("session list", () => {
  it("applies a storm of socket events in a few list writes, losing none", async () => {
    const { seal, open } = await setup(20);
    const a = open();
    await a.refresh();
    const events: UpdateBody[] = [];
    for (let i = 1; i <= 200; i++) {
      const sid = `s${i % 20}`;
      events.push({ t: "new-message", sid, message: { id: `m${i}`, seq: i, createdAt: 5000 + i, content: await seal(sid, reply(`text ${i}`)) } });
    }
    const write = vi.spyOn(a.qc, "setQueryData");
    const notify = vi.fn();
    a.account.presence.subscribe(notify);
    vi.useFakeTimers();
    try {
      await Promise.all(events.map((e) => a.priv.onUpdate(e)));
      a.priv.onEphemeral({ type: "alive-batch", sessions: a.list().map((s) => ({ id: s.id, activeAt: 9000, thinking: true })) });
      for (let i = 0; i < 100; i++) a.priv.onEphemeral({ type: "activity", id: "s3", active: true, activeAt: 9001 + i, thinking: false, background: 2 });
      vi.advanceTimersByTime(1000);
    } finally {
      vi.useRealTimers();
    }
    expect(write.mock.calls.length).toBeLessThan(5);
    expect(notify.mock.calls.length).toBeLessThan(5);
    const by = new Map(a.list().map((s) => [s.id, s]));
    expect(by.get("s0")).toMatchObject({ lastSeq: 200, activeAt: 9000, latestText: { text: "text 200" } });
    expect(by.get("s3")).toMatchObject({ lastSeq: 183, activeAt: 9100 });
    expect(a.account.presence.get().get("s3")).toEqual({ activeAt: 9100, thinking: false, background: 2 });
    expect(a.account.presence.get().get("s4")?.thinking).toBe(true);
  });

  it("names the versions the socket brought, and keeps what the server then leaves out", async () => {
    const { rows, seal, open } = await setup(3);
    const a = open();
    await a.refresh();
    const metadata = await seal("s1", { name: "Renamed" });
    await a.priv.onUpdate({ t: "update-session", id: "s1", metadata: { value: metadata, version: 2 }, agentState: { value: await seal("s1", { controlledByUser: true }), version: 4 } });
    const api = a.account.api as unknown as Record<string, unknown>;
    const asked: unknown[] = [];
    api.listActiveSessions = async (known: Record<string, unknown>) => {
      asked.push(known.s1);
      return [{ ...rows[1]!, metadata: "", dataEncryptionKey: null, metadataVersion: 2, agentState: "", agentStateVersion: 4, activeAt: 77 }];
    };
    await a.refresh();
    expect(asked).toEqual([{ metadataVersion: 2, agentStateVersion: 4 }]);
    // Another tab opens from the cache this wrote: ciphertext and key are whole.
    const b = open();
    (b.account.api as unknown as Record<string, unknown>).listSessions = async () => [];
    await vi.waitFor(async () => {
      await b.refresh();
      expect(b.list().find((s) => s.id === "s1")).toMatchObject({ meta: { name: "Renamed" }, metadataVersion: 2, activeAt: 77, undecryptable: false });
    });
  });

  it("a wake reads the open chat at once when the socket may have missed something", async () => {
    const a = (await setup(1)).open();
    await a.refresh();
    const getMessages = vi.fn(async () => ({ messages: [], hasMore: false }));
    (a.account.api as unknown as Record<string, unknown>).getMessages = getMessages;
    vi.stubGlobal("document", { visibilityState: "visible" });
    const wake = () => (a.account as unknown as { onVisible(): void }).onVisible();
    const { store, release } = await a.account.openChat(a.list()[0]!);
    await store.catchUp();
    getMessages.mockClear();
    wake();
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledOnce());
    release();
    getMessages.mockClear();
    wake(); // a closed chat waits for the list to say it moved
    await new Promise((r) => setTimeout(r, 5));
    expect(getMessages).not.toHaveBeenCalled();
  });

  it("shows a lone event at once", async () => {
    const a = (await setup(2)).open();
    await a.refresh();
    a.priv.onEphemeral({ type: "activity", id: "s1", active: false, activeAt: 77 });
    expect(a.list().find((s) => s.id === "s1")).toMatchObject({ active: false, activeAt: 77 });
  });

  it("a listing neither undoes nor drops socket updates that land while it decodes", async () => {
    const { rows, seal, open } = await setup(3);
    const a = open();
    await a.refresh();
    const fetching = a.refresh();
    await a.priv.onUpdate({ t: "update-session", id: "s1", metadata: { value: await seal("s1", { name: "Renamed" }), version: 2 } });
    await a.priv.onUpdate({ t: "archive-session", sid: "s2", archived: true });
    await fetching;
    expect(rows[1]!.metadataVersion).toBe(1); // the listing still had the old name
    expect(a.list().find((s) => s.id === "s1")).toMatchObject({ meta: { name: "Renamed" }, metadataVersion: 2 });
    rows[2]!.archived = true; // as the server that sent the event has it
    await a.refresh(); // applies what the live throttle still holds
    expect(a.list().find((s) => s.id === "s2")?.archived).toBe(true);
    expect(a.list().find((s) => s.id === "s1")?.meta.name).toBe("Renamed");
  });

  it("decrypts a relisted row only when its version moved", async () => {
    const { rows, seal, open } = await setup(3);
    const a = open();
    await a.refresh();
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    try {
      await a.refresh(); // the delta's overlap lists all three again
      expect(decrypt).not.toHaveBeenCalled();
      Object.assign(rows[0]!, { metadata: await seal("s0", { name: "New" }), metadataVersion: 2 });
      await a.refresh();
      expect(decrypt).toHaveBeenCalledTimes(1);
      expect(a.list().find((s) => s.id === "s0")?.meta.name).toBe("New");
    } finally {
      decrypt.mockRestore();
    }
  });

  it("reopens from the cache without X25519, storing no plaintext", async () => {
    const { open } = await setup(5);
    await open().refresh();
    const stored = await vi.waitFor(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open("happy-web", 2);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error!);
      });
      const all = await new Promise<unknown[]>((resolve) => {
        const r = db.transaction("cache").objectStore("cache").getAll();
        r.onsuccess = () => resolve(r.result as unknown[]);
      });
      db.close();
      expect(all).toHaveLength(6);
      return all;
    });
    expect(JSON.stringify(stored)).not.toContain("Secret name");
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    try {
      const again = open();
      await again.refresh();
      expect(again.list().map((s) => s.meta.name).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `Secret name ${i}`));
      expect(derive).not.toHaveBeenCalled();
    } finally {
      derive.mockRestore();
    }
  });
});

describe("message reads behind the list", () => {
  type Query = { sessionId: string; afterSeq: number; limit: number };

  async function reading() {
    const s = await setup(2);
    const seen = JSON.stringify({ s0: 10, s1: 10 });
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k.startsWith("happy.seen:") ? seen : null), setItem: () => undefined });
    for (const r of s.rows) r.lastSeq = 10;
    const a = s.open();
    const api = a.account.api as unknown as Record<string, unknown>;
    api.getKv = async () => null;
    const reads: Query[] = [];
    api.readPages = async (queries: Query[]) => void reads.push(...queries);
    await (a.account as unknown as { reads: { load(): Promise<void> } }).reads.load();
    // The message pass runs behind the list; both reads are recorded within a tick.
    const refresh = async () => {
      await a.refresh();
      await new Promise((r) => setTimeout(r, 0));
    };
    const live = async (sid: string, seq: number, rec: unknown) => a.priv.onUpdate({ t: "new-message", sid, message: { id: `${sid}-${seq}`, seq, createdAt: 9000 + seq, content: await s.seal(sid, rec) } });
    return { ...a, reads, refresh, live };
  }

  afterEach(() => void vi.unstubAllGlobals());

  it("does not fetch live messages again, but does after a gap", async () => {
    const a = await reading();
    await a.refresh();
    a.reads.length = 0;
    const tool = { role: "agent", content: { type: "output", data: { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } } } };
    await a.live("s0", 11, tool);
    await a.live("s0", 12, reply("done"));
    await a.live("s1", 12, reply("11 never arrived"));
    await a.refresh();
    expect(a.account.unread.labels.get().get("s0")).toBe("1");
    expect(a.reads.filter((q) => q.limit === 200)).toEqual([{ sessionId: "s1", afterSeq: 10, limit: 200 }]);
    expect(a.reads.some((q) => q.sessionId === "s0")).toBe(false);
  });
});
