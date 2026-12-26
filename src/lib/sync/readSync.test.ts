import { describe, expect, it, vi } from "vitest";
import type { ApiClient, KvWrite } from "../api/client";
import { decodeBase64, encodeBase64 } from "../crypto/base64";
import { decryptLegacyJson, encryptLegacyJson } from "../crypto/primitives";
import { differs, FOLD_AFTER_MS, mergeReadDocs, isReadKey, newerEntry, parseReadDoc, pruneReadDoc, READ_KV_KEY, READ_RECENT_KV_KEY, ReadSync, RECENT_WAIT_MS, SEEN_SYNC_MS, TRIAGE_SYNC_MS, type ReadDoc } from "./readSync";

const secret = new Uint8Array(32).fill(7);
const seal = (v: unknown) => encodeBase64(encryptLegacyJson(v, secret));
const open = (v: string) => decryptLegacyJson(decodeBase64(v), secret);

describe("read-state model", () => {
  it("merges seen by max and inbox by newest stamp", () => {
    const a: ReadDoc = { seen: { x: 5, y: 1 }, inbox: { "x/1": { read: true, at: 2 }, "x/2": { at: 9 } } };
    const b: ReadDoc = { seen: { x: 3, y: 4, z: 0 }, inbox: { "x/1": { done: true, read: true, at: 3 }, "x/2": { read: true, at: 1 } } };
    expect(mergeReadDocs(a, b)).toEqual({
      seen: { x: 5, y: 4, z: 0 },
      inbox: { "x/1": { done: true, read: true, at: 3 }, "x/2": { at: 9 } },
    });
    // Commutative, so concurrent writers converge.
    expect(mergeReadDocs(b, a)).toEqual(mergeReadDocs(a, b));
  });

  it("breaks stamp ties by content, not key order", () => {
    expect(newerEntry(undefined, { at: 0 })).toBe(true);
    expect(newerEntry({ read: true, at: 1 }, { at: 1, read: true })).toBe(false);
    expect(newerEntry({ at: 1 }, { read: true, at: 1 }) !== newerEntry({ read: true, at: 1 }, { at: 1 })).toBe(true);
  });

  it("prunes unlisted sessions and ignores pruned keys when diffing", () => {
    const d: ReadDoc = { seen: { x: 1, gone: 2 }, inbox: { "x/1": { at: 1 }, "gone/1": { at: 1 } } };
    const p = pruneReadDoc(d, (id) => id === "x");
    expect(p).toEqual({ seen: { x: 1 }, inbox: { "x/1": { at: 1 } } });
    expect(differs(p, d)).toBe(false);
    expect(differs(d, p)).toBe(true);
  });

  it("refuses newer versions", () => {
    expect(parseReadDoc({ v: 2, seen: {} })).toBeNull();
    expect(parseReadDoc({ v: 1, seen: { a: 1, b: "x" }, inbox: { "a/1": { read: true, at: 3 } } })).toEqual({ seen: { a: 1 }, inbox: { "a/1": { read: true, at: 3 } } });
  });
});

interface Entry {
  value: string;
  version: number;
}

function fakeKv(initial?: Entry, recentEntry?: Entry) {
  const entries = new Map<string, Entry>();
  if (initial) entries.set(READ_KV_KEY, initial);
  if (recentEntry) entries.set(READ_RECENT_KV_KEY, recentEntry);
  /** Accepted writes of each entry, without the recent one's `since`. */
  const puts: unknown[] = [];
  const recentPuts: unknown[] = [];
  const sizes: number[] = [];
  const api = {
    getKv: vi.fn(async (key: string) => entries.get(key) ?? null),
    putKv: vi.fn(async (key: string, value: string, version: number, _opts?: { keepalive?: boolean }): Promise<KvWrite> => {
      const entry = entries.get(key);
      if ((entry?.version ?? -1) !== version) return { ok: false, value: entry?.value ?? null, version: entry?.version ?? -1 };
      entries.set(key, { value, version: version + 1 });
      sizes.push(value.length);
      const { since: _since, ...doc } = open(value) as Record<string, unknown>;
      (key === READ_KV_KEY ? puts : recentPuts).push(doc);
      return { ok: true, version: version + 1 };
    }),
  };
  const read = (key: string) => (entries.has(key) ? parseReadDoc(open(entries.get(key)!.value))! : { seen: {}, inbox: {} });
  return {
    api: api as unknown as ApiClient,
    putKv: api.putKv,
    puts,
    recentPuts,
    sizes,
    set: (v: unknown, version: number, key = READ_KV_KEY) => entries.set(key, { value: seal(v), version }),
    big: () => read(READ_KV_KEY),
    all: () => mergeReadDocs(read(READ_KV_KEY), read(READ_RECENT_KV_KEY)),
  };
}

function sync(api: ApiClient, local: ReadDoc) {
  const applied: ReadDoc[] = [];
  const s = new ReadSync(api, secret, {
    local: () => local,
    apply: (d) => void applied.push(d),
    keep: () => null,
  });
  return { s, applied };
}

describe("ReadSync", () => {
  it("applies the remote doc and writes back only what it adds", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 3 }, inbox: {} }), version: 4 });
    const { s, applied } = sync(kv.api, { seen: { a: 2, b: 1 }, inbox: {} });
    await s.load();
    await s.ready;
    expect(applied).toEqual([{ seen: { a: 3 }, inbox: {} }]);
    await s.flush();
    expect(kv.recentPuts).toEqual([{ v: 1, seen: { b: 1 }, inbox: {} }]);
    await s.flush();
    expect(kv.recentPuts).toHaveLength(1);
    expect(kv.puts).toEqual([]);
    s.stop();
  });

  it("checks both versions on reconnect and keeps unchanged read marks", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 3 }, inbox: {} }), version: 4 });
    kv.set({ v: 1, seen: { b: 4 }, inbox: {} }, 0, READ_RECENT_KV_KEY);
    const { s, applied } = sync(kv.api, { seen: { a: 3, b: 4 }, inbox: {} });
    await s.load();
    const count = applied.length;
    kv.api.getKv = vi.fn(async () => undefined);
    await s.load();
    expect(kv.api.getKv).toHaveBeenCalledWith(READ_KV_KEY, undefined, 4);
    expect(kv.api.getKv).toHaveBeenCalledWith(READ_RECENT_KV_KEY, undefined, 0);
    expect(applied).toHaveLength(count);
    await s.flush();
    expect(kv.putKv).not.toHaveBeenCalled();
    s.stop();
  });

  it("merges and retries after a lost race", async () => {
    const kv = fakeKv();
    const { s } = sync(kv.api, { seen: { a: 1 }, inbox: {} });
    await s.load();
    kv.set({ v: 1, seen: { z: 9 }, inbox: {} }, 0, READ_RECENT_KV_KEY);
    await s.flush();
    expect(kv.recentPuts).toEqual([{ v: 1, seen: { a: 1, z: 9 }, inbox: {} }]);
    s.stop();
  });

  it("never writes over a document it can't read", async () => {
    const kv = fakeKv({ value: encodeBase64(new Uint8Array([1, 2, 3])), version: 1 });
    const { s, applied } = sync(kv.api, { seen: { a: 1 }, inbox: {} });
    await s.load();
    await s.flush();
    expect(applied).toEqual([]);
    expect(kv.api.putKv).not.toHaveBeenCalled();
  });

  it("merges the recent marks, and writes only what neither entry has", async () => {
    const base = { v: 1, seen: { a: 3, b: 7 }, inbox: { "a/1": { read: true, at: 5 } } };
    const recent = { v: 1, seen: { a: 9, b: 2 }, inbox: { "a/1": { done: true, at: 6 } } };
    const kv = fakeKv({ value: seal(base), version: 4 }, { value: seal(recent), version: 11 });
    const local: ReadDoc = { seen: { a: 9, b: 7 }, inbox: { "a/1": { done: true, at: 6 } } };
    const { s, applied } = sync(kv.api, local);
    await s.load();
    expect(applied.reduce(mergeReadDocs)).toEqual({ seen: { a: 9, b: 7 }, inbox: { "a/1": { done: true, at: 6 } } });
    // Already shared through the recent entry: no reason to send the big one.
    await s.flush();
    expect(kv.puts).toEqual([]);
    expect(kv.recentPuts).toEqual([]);
    // A mark of our own joins the others there.
    local.seen.b = 8;
    await s.flush();
    expect(kv.puts).toEqual([]);
    expect(kv.recentPuts).toEqual([{ v: 1, seen: { a: 9, b: 8 }, inbox: { "a/1": { done: true, at: 6 } } }]);
    s.stop();
  });

  it("follows live changes of both entries by their own versions", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 1 }, inbox: {} }), version: 40 });
    const { s, applied } = sync(kv.api, { seen: { a: 9 }, inbox: {} });
    expect([READ_KV_KEY, READ_RECENT_KV_KEY, "session-folders"].map(isReadKey)).toEqual([true, true, false]);
    await s.load();
    applied.length = 0;
    s.onKvChange(seal({ v: 1, seen: { a: 5 }, inbox: {} }), 1, READ_RECENT_KV_KEY);
    s.onKvChange(seal({ v: 1, seen: { a: 4 }, inbox: {} }), 1, READ_RECENT_KV_KEY); // a repeat
    s.onKvChange(seal({ v: 1, seen: { a: 6 }, inbox: {} }), 41, READ_KV_KEY);
    s.onKvChange(seal({ v: 1, seen: { a: 2 }, inbox: {} }), 40, READ_KV_KEY); // stale
    expect(applied.map((d) => d.seen)).toEqual([{ a: 5 }, { a: 6 }]);
    s.stop();
  });

  it("ignores a recent entry it can't read, without giving up on the main one", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 1 }, inbox: {} }), version: 1 }, { value: seal({ v: 2 }), version: 1 });
    const { s, applied } = sync(kv.api, { seen: { a: 2 }, inbox: {} });
    await s.load();
    expect(applied).toEqual([{ seen: { a: 1 }, inbox: {} }]);
    await s.flush();
    expect(kv.puts).toEqual([{ v: 1, seen: { a: 2 }, inbox: {} }]);
  });

  it("ends with the same marks whichever entry arrives first, or stale and last", async () => {
    type Change = Parameters<ReadSync["onKvChange"]>;
    const big = (seen: Record<string, number>, version: number): Change => [seal({ v: 1, seen, inbox: { "a/1": { read: true, at: 5 } } }), version, READ_KV_KEY];
    const small = (seen: Record<string, number>, version: number): Change => [seal({ v: 1, seen, inbox: { "a/1": { done: true, at: 6 } } }), version, READ_RECENT_KV_KEY];
    const orders = [
      [big({ a: 3, b: 7 }, 5), small({ a: 9 }, 2)],
      [small({ a: 9 }, 2), big({ a: 3, b: 7 }, 5)],
      [big({ a: 3, b: 7 }, 5), small({ a: 9 }, 2), big({ a: 1, b: 1 }, 4)],
      [big({ a: 3, b: 7 }, 5), small({ a: 9 }, 2), small({}, 3)], // folded or deleted
    ];
    for (const order of orders) {
      let local: ReadDoc = { seen: { a: 2 }, inbox: {} };
      const s = new ReadSync(fakeKv().api, secret, { local: () => local, apply: (d) => void (local = mergeReadDocs(local, d)), keep: () => null });
      for (const change of order) s.onKvChange(...change);
      expect(local).toEqual({ seen: { a: 9, b: 7 }, inbox: { "a/1": { done: true, at: 6 } } });
      s.stop();
    }
  });

  it("is ready only once both entries are in", async () => {
    let answer!: (e: { value: string; version: number }) => void;
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 1 }, inbox: {} }), version: 1 });
    const main = kv.api.getKv;
    kv.api.getKv = (key) => (key === READ_RECENT_KV_KEY ? new Promise((r) => (answer = r)) : main(key));
    const { s, applied } = sync(kv.api, { seen: {}, inbox: {} });
    let ready = false;
    void s.ready.then(() => (ready = true));
    const loading = s.load();
    await new Promise((r) => setTimeout(r, 5));
    expect([applied.length, ready]).toEqual([1, false]);
    answer({ value: seal({ v: 1, seen: { b: 2 }, inbox: {} }), version: 1 });
    await loading;
    expect(applied.map((d) => d.seen)).toEqual([{ a: 1 }, { b: 2 }]);
    await s.ready;
    s.stop();
  });

  it.each(["fails", "hangs"])("gives up waiting for a recent entry that %s, keeping the main one", async (how) => {
    vi.useFakeTimers();
    try {
      const kv = fakeKv({ value: seal({ v: 1, seen: { a: 5 }, inbox: {} }), version: 1 });
      const main = kv.api.getKv;
      let tries = 0;
      kv.api.getKv = (key) => {
        if (key !== READ_RECENT_KV_KEY) return main(key);
        tries++;
        return how === "fails" ? Promise.reject(new Error("500")) : new Promise(() => undefined);
      };
      const { s, applied } = sync(kv.api, { seen: { a: 6 }, inbox: {} });
      const loading = s.load();
      await vi.advanceTimersByTimeAsync(RECENT_WAIT_MS);
      await loading;
      await s.ready;
      expect(tries).toBe(how === "fails" ? 3 : 1);
      expect(applied).toEqual([{ seen: { a: 5 }, inbox: {} }]);
      await s.flush();
      expect(kv.recentPuts.at(-1)).toEqual({ v: 1, seen: { a: 6 }, inbox: {} });
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the loaded entry when the browser is idle, or at once to write on hide", async () => {
    const idle: (() => void)[] = [];
    vi.stubGlobal("requestIdleCallback", (f: () => void) => idle.push(f));
    try {
      const kv = fakeKv({ value: seal({ v: 1, seen: { a: 1 }, inbox: {} }), version: 1 });
      const { s, applied } = sync(kv.api, { seen: { a: 2 }, inbox: {} });
      let ready = false;
      void s.ready.then(() => (ready = true));
      const loading = s.load();
      await vi.waitFor(() => expect(idle).toHaveLength(1));
      expect([applied.length, ready]).toEqual([0, false]);
      await s.flush(); // the page is hidden before the browser was ever idle
      expect(kv.recentPuts).toEqual([{ v: 1, seen: { a: 2 }, inbox: {} }]);
      await loading;
      expect(ready).toBe(true);
      idle[0]!(); // too late to matter
      expect(applied).toHaveLength(1);

      // A reconnect that finds the same version opens nothing.
      const again = s.load();
      await vi.waitFor(() => expect(idle).toHaveLength(2));
      idle[1]!();
      await again;
      expect(applied).toHaveLength(1);
      s.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("answers both of two overlapping loads", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 5 }, inbox: {} }), version: 1 });
    const { s, applied } = sync(kv.api, { seen: {}, inbox: {} });
    await Promise.all([s.load(), s.load()]);
    expect(applied).toEqual([{ seen: { a: 5 }, inbox: {} }]);
    s.stop();
  });

  it("coalesces seen marks into one write per window, brought forward by triage", async () => {
    vi.useFakeTimers();
    try {
      const kv = fakeKv();
      const local: ReadDoc = { seen: { a: 1 }, inbox: {} };
      const { s } = sync(kv.api, local);
      const loading = s.load();
      await vi.advanceTimersByTimeAsync(1);
      await loading;
      // An agent replying every 3s must not push the write back forever.
      for (let t = 0; t < SEEN_SYNC_MS; t += 3_000) {
        local.seen.a = (local.seen.a ?? 0) + 1;
        s.schedule();
        await vi.advanceTimersByTimeAsync(3_000);
      }
      expect(kv.recentPuts).toHaveLength(1);
      local.seen.a = 99;
      s.schedule();
      await vi.advanceTimersByTimeAsync(TRIAGE_SYNC_MS);
      expect(kv.recentPuts).toHaveLength(1);
      s.schedule(TRIAGE_SYNC_MS);
      await vi.advanceTimersByTimeAsync(TRIAGE_SYNC_MS);
      expect(kv.recentPuts).toHaveLength(2);
      s.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("with a long session list", () => {
    const many = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`session-${i}-0123456789abcdef`, 1]));
    const loaded = async (recent?: Entry) => {
      const kv = fakeKv({ value: seal({ v: 1, seen: many, inbox: {} }), version: 1 }, recent);
      const local: ReadDoc = { seen: { ...many }, inbox: {} };
      const { s } = sync(kv.api, local);
      await s.load();
      return { kv, local, s };
    };

    it("sends a new mark alone, not the whole document", async () => {
      const { kv, local, s } = await loaded();
      local.seen["session-7-0123456789abcdef"] = 2;
      await s.flush();
      expect(kv.puts).toEqual([]);
      expect(kv.sizes).toHaveLength(1);
      expect(kv.sizes[0]).toBeLessThan(500);
      s.stop();
    });

    it("folds into the big entry once enough marks wait, then starts the recent one afresh", async () => {
      const { kv, local, s } = await loaded();
      for (const id of Object.keys(many).slice(0, 500)) local.seen[id] = 2;
      await s.flush();
      expect([kv.puts.length, kv.recentPuts.length]).toEqual([1, 0]);
      expect(kv.big().seen).toEqual(local.seen);
      local.seen.fresh = 1;
      await s.flush();
      expect(kv.recentPuts).toEqual([{ v: 1, seen: { fresh: 1 }, inbox: {} }]);
      s.stop();
    });

    it("folds marks that waited too long, for tabs that read only the big entry", async () => {
      const old = { v: 1, seen: { waiting: 4 }, inbox: {}, since: Date.now() - FOLD_AFTER_MS };
      const { kv, s } = await loaded({ value: seal(old), version: 3 });
      await s.flush();
      expect(kv.big().seen.waiting).toBe(4);
      await s.flush();
      expect(kv.puts).toHaveLength(1);
      s.stop();
    });

    it("on hide, sends the marks alone in a request that outlives the tab", async () => {
      const { kv, local, s } = await loaded();
      for (const id of Object.keys(many).slice(0, 500)) local.seen[id] = 2;
      await s.flush(true);
      expect(kv.puts).toEqual([]);
      expect(kv.putKv.mock.calls[0]![3]).toEqual({ keepalive: true });
      expect(kv.sizes[0]).toBeLessThan(64 * 1024);
      expect(kv.all().seen).toEqual(local.seen);
      s.stop();
    });
  });

  it("loses no mark when browsers write and fold at the same time", async () => {
    const kv = fakeKv({ value: seal({ v: 1, seen: { a: 1 }, inbox: {} }), version: 1 });
    const locals: ReadDoc[] = [0, 1, 2].map(() => ({ seen: {}, inbox: {} }));
    const tabs = locals.map((local) => sync(kv.api, local).s);
    await Promise.all(tabs.map((t) => t.load()));
    const want: Record<string, number> = { a: 1 };
    for (let round = 0; round < 12; round++) {
      locals.forEach((local, tab) => {
        // One tab marks a lot at once, which folds; the others a little.
        for (let i = 0; i < (round % 3 === tab ? 300 : 1); i++) {
          const id = `t${tab}-r${round}-${i}-0123456789abcdef`;
          local.seen[id] = want[id] = round + 1;
        }
      });
      await Promise.all(tabs.map((t, i) => t.flush((round + i) % 4 === 0)));
      expect(kv.all().seen).toEqual(want);
    }
    expect(kv.puts.length).toBeGreaterThan(0);
    expect(kv.recentPuts.length).toBeGreaterThan(0);
    tabs.forEach((t) => t.stop());
  });
});
