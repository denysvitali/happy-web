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

  it("recovers a socket jump from the last covered seq even after a failed gap fetch", async () => {
    const { api, getMessages } = fakeApi(13, 20, [1]);
    getMessages.mockResolvedValueOnce({ messages: range(1, 10).map(row), hasMore: false });
    const store = new ChatStore("s", api, cipher);
    await store.open(10);
    await store.onSocketMessage(row(13));
    expect(seqs(store)).toEqual([...range(1, 10), 13]);
    await vi.waitFor(() => expect(store.meta.get().error).toMatch(/stalled/));
    await store.catchUp();
    expect(getMessages.mock.calls.map((call) => call[1])).toEqual([0, 10, 10]);
    expect(seqs(store)).toEqual(range(1, 13));
    expect(store.meta.get().error).toBeUndefined();
    await store.onSocketMessage(row(14));
    await store.catchUp();
    expect(getMessages.mock.calls.at(-1)?.[1]).toBe(14);
  });

  it("keeps socket messages arriving while the tail request is in flight", async () => {
    const { api, getMessages } = fakeApi(11, 20);
    let finish!: () => void;
    getMessages.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ messages: range(1, 10).map(row), hasMore: false });
    }));
    const store = new ChatStore("s", api, cipher);
    const opening = store.open(10);
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledOnce());
    await store.onSocketMessage(row(11));
    expect(seqs(store)).toEqual([11]);
    finish();
    await opening;
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2));
    expect(getMessages.mock.calls[1]?.[1]).toBe(10);
    expect(seqs(store)).toEqual(range(1, 11));
  });

  it("crosses empty tail and backfill ranges, then stops searching at the start", async () => {
    const { api, getMessages } = fakeApi(0, 10);
    getMessages.mockImplementation(async (_id, after) => ({
      messages: [12, 95].filter((seq) => seq > after).map(row),
      hasMore: false,
    }));
    const store = new ChatStore("s", api, cipher);
    await store.open(450);
    await settle(store);
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 251 });
    await store.loadOlder();
    expect(seqs(store)).toEqual([95]);
    expect(store.meta.get().firstSeq).toBe(51);
    await store.loadOlder();
    await store.loadOlder();
    expect(store.meta.get().firstSeq).toBe(1);
    expect(seqs(store)).toEqual([12, 95]);
    expect(getMessages.mock.calls.map((call) => call[1])).toEqual([420, 370, 320, 270, 250, 50, 0]);
  });

  it("does not skip older rows when byte caps split a range over 100 pages", async () => {
    const { api } = fakeApi(400, 1);
    const store = new ChatStore("s", api, cipher);
    await store.open(400);
    await settle(store);
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(1, 400));
  });

  it("resumes a stalled forward cursor and follows every byte-capped page without a known tail", async () => {
    const { api, getMessages } = fakeApi(105, 1);
    getMessages.mockResolvedValueOnce({ messages: [row(1)], hasMore: true })
      .mockResolvedValueOnce({ messages: [row(1)], hasMore: true });
    const store = new ChatStore("s", api, cipher);
    await store.open(undefined);
    expect(store.meta.get().error).toBe("Message history did not advance");
    await store.catchUp();
    expect(getMessages.mock.calls[2]?.[1]).toBe(1);
    expect(seqs(store)).toEqual(range(1, 105));
  });

  it("stops on a non-advancing page and keeps its retry boundary", async () => {
    const { api, getMessages } = fakeApi(400, 200);
    const store = new ChatStore("s", api, cipher);
    await store.open(400);
    await settle(store);
    getMessages.mockResolvedValueOnce({ messages: [], hasMore: true });
    await store.loadOlder();
    expect(store.meta.get()).toMatchObject({ firstSeq: 201, error: "Message history did not advance" });
    await store.loadOlder();
    expect(store.meta.get().error).toBeUndefined();
    expect(seqs(store)).toEqual(range(1, 400));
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
