import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import type { MessageRow } from "../api/schemas";
import type { Cipher } from "../crypto/cipher";
import { ChatStore } from "./chatStore";

const row = (seq: number): MessageRow => ({ id: `m${seq}`, seq, content: "x", localId: null, createdAt: seq });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A server holding seqs 1..total that cuts every page after `perPage` rows
 * (as `max_bytes` does), optionally failing the listed calls. */
function fakeApi(total: number, perPage: number, failCalls: number[] = []) {
  let calls = 0;
  const getMessages = vi.fn(async (_id: string, after: number, limit: number) => {
    if (failCalls.includes(++calls)) throw new Error("Request stalled for 20s on /v3/sessions/s/messages");
    const rest = range(after + 1, total).map(row);
    const page = rest.slice(0, Math.min(perPage, limit));
    return { messages: page, hasMore: rest.length > page.length };
  });
  return { api: { getMessages } as unknown as ApiClient, getMessages };
}

const cipher = { decrypt: async () => ({ role: "agent", content: { type: "text", text: "hi" } }) } as unknown as Cipher;
const seqs = (s: ChatStore) => s.state.get().messages.map((m) => m.seq);

/** Resolves once the store's serialized work (incl. backfill steps) is idle. */
async function settle(store: ChatStore) {
  for (let i = 0; i < 50 && store.meta.get().loading; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("ChatStore", () => {
  it("open shows the newest messages first, then prepends older chunks down to 200", async () => {
    const { api } = fakeApi(250, 20);
    const store = new ChatStore("s", api, cipher);
    const snapshots: number[][] = [];
    store.state.subscribe(() => snapshots.push(seqs(store)));
    await store.open(250);
    await settle(store);

    expect(snapshots[0]).toEqual(range(221, 240)); // first byte-capped page of the tail
    expect(snapshots[1]).toEqual(range(221, 250));
    // Each older chunk lands in a single update, newest chunk first.
    expect(snapshots.slice(2).map((s) => s[0])).toEqual([171, 121, 71, 51]);
    expect(seqs(store)).toEqual(range(51, 250));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 51 });
  });

  it("catch-up resumes an initial load that failed midway", async () => {
    const { api } = fakeApi(10, 4, [2]);
    const store = new ChatStore("s", api, cipher);
    await store.open(10);
    expect(seqs(store)).toEqual(range(1, 4));
    expect(store.meta.get().error).toMatch(/stalled/);

    await store.catchUp();
    expect(seqs(store)).toEqual(range(1, 10));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 1 });
  });

  it("a failed backfill stops loading and leaves Load earlier to the user", async () => {
    const { api } = fakeApi(100, 100, [2]);
    const store = new ChatStore("s", api, cipher);
    await store.open(100);
    await settle(store);
    expect(seqs(store)).toEqual(range(71, 100));
    expect(store.meta.get()).toMatchObject({ loading: false, firstSeq: 71 });

    await store.loadOlder();
    expect(seqs(store)).toEqual(range(1, 100));
    expect(store.meta.get().firstSeq).toBe(1);
  });

  it("loadOlder gathers split pages and prepends them at once", async () => {
    const { api } = fakeApi(450, 70);
    const store = new ChatStore("s", api, cipher);
    await store.open(450);
    await settle(store);
    const updates = vi.fn();
    store.state.subscribe(updates);
    await store.loadOlder();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(seqs(store)).toEqual(range(51, 450));
    expect(store.meta.get().firstSeq).toBe(51);
  });
});
