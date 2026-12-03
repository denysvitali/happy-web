import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import type { MessageRow } from "../api/schemas";
import type { Cipher } from "../crypto/cipher";
import { ChatStore } from "./chatStore";

const row = (seq: number): MessageRow => ({ id: `m${seq}`, seq, content: "x", localId: null, createdAt: seq, updatedAt: seq }) as MessageRow;

/** A server holding seqs 1..total that cuts every page after `perPage` rows
 * (as `max_bytes` does), optionally failing the listed calls. */
function fakeApi(total: number, perPage: number, failCalls: number[] = []) {
  let calls = 0;
  const getMessages = vi.fn(async (_id: string, after: number, limit: number) => {
    if (failCalls.includes(++calls)) throw new Error("Request stalled for 20s on /v3/sessions/s/messages");
    const rest = Array.from({ length: Math.max(0, total - after) }, (_, i) => row(after + 1 + i));
    const page = rest.slice(0, Math.min(perPage, limit));
    return { messages: page, hasMore: rest.length > page.length };
  });
  return { api: { getMessages } as unknown as ApiClient, getMessages };
}

const cipher = { decrypt: async () => ({ role: "agent", content: { type: "text", text: "hi" } }) } as unknown as Cipher;
const seqs = (s: ChatStore) => s.state.get().messages.map((m) => m.seq);

describe("ChatStore", () => {
  it("open streams byte-capped pages until hasMore is false", async () => {
    const { api, getMessages } = fakeApi(250, 30);
    const store = new ChatStore("s", api, cipher);
    await store.open(250);
    expect(seqs(store)).toEqual(Array.from({ length: 200 }, (_, i) => 51 + i));
    expect(getMessages).toHaveBeenCalledTimes(7);
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 51 });
  });

  it("catch-up resumes an initial load that failed midway", async () => {
    const { api } = fakeApi(100, 30, [3]);
    const store = new ChatStore("s", api, cipher);
    await store.open(100);
    expect(seqs(store)).toHaveLength(60);
    expect(store.meta.get().error).toMatch(/stalled/);

    await store.catchUp();
    expect(seqs(store)).toEqual(Array.from({ length: 100 }, (_, i) => 1 + i));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 1 });
  });

  it("loadOlder gathers split pages up to the first loaded seq and prepends them at once", async () => {
    const { api } = fakeApi(450, 70);
    const store = new ChatStore("s", api, cipher);
    await store.open(450);
    const updates = vi.fn();
    store.state.subscribe(updates);
    await store.loadOlder();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(seqs(store)).toEqual(Array.from({ length: 400 }, (_, i) => 51 + i));
    expect(store.meta.get().firstSeq).toBe(51);
  });
});
