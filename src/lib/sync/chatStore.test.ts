import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import type { MessageRow } from "../api/schemas";
import type { Cipher } from "../crypto/cipher";
import { tracer } from "../trace/tracer";
import { ChatStore } from "./chatStore";
import type { CachedChat } from "./messageCache";
import { MAX_MESSAGE_CONTENT } from "./imageNotes";
import { normalizeRecord } from "./normalize";

const row = (seq: number): MessageRow => ({ id: `m${seq}`, seq, content: "x", localId: null, createdAt: seq });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A server holding seqs 1..total that cuts every page after `perPage` rows
 * (as `max_bytes` does), optionally failing the listed calls. */
function fakeApi(total: number, perPage: number, failCalls: number[] = []) {
  let calls = 0;
  const getMessages = vi.fn(async (_id: string, after: number, limit: number, _signal?: AbortSignal) => {
    if (failCalls.includes(++calls)) throw new Error("Request stalled for 20s on /v3/sessions/s/messages");
    const rest = range(after + 1, total).map(row);
    const page = rest.slice(0, Math.min(perPage, limit));
    return { messages: page, hasMore: rest.length > page.length };
  });
  return { api: { getMessages } as unknown as ApiClient, getMessages };
}

const cipher = { decrypt: async () => ({ role: "agent", content: { type: "text", text: "hi" } }) } as unknown as Cipher;
const noImages = () => Promise.reject(new Error("no images expected"));
const seqs = (s: ChatStore) => s.state.get().messages.map((m) => m.seq);

/** Resolves once the store's serialized work (incl. backfill steps) is idle. */
async function settle(store: ChatStore) {
  for (let i = 0; i < 50 && store.meta.get().loading; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("ChatStore", () => {
  it("coalesces queued catch-ups, but still checks after an in-flight read", async () => {
    const { api, getMessages } = fakeApi(0, 10);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(0);
    const first = store.catchUp();
    await Promise.resolve();
    await Promise.all([first, store.catchUp(), store.catchUp()]);
    expect(getMessages).toHaveBeenCalledTimes(3);
  });

  it("only polls after a send if the socket missed its confirmation", async () => {
    vi.useFakeTimers();
    try {
      const { api, getMessages } = fakeApi(0, 10);
      api.sendMessage = async () => ({ messages: [] });
      const store = new ChatStore("s", api, { ...cipher, encrypt: async () => "encrypted" }, noImages);
      await store.open(0);
      await store.send("one", undefined, [], "one");
      await store.onSocketMessage({ ...row(1), localId: "one" });
      await vi.advanceTimersByTimeAsync(1500);
      expect(getMessages).toHaveBeenCalledTimes(1);
      await store.send("two", undefined, [], "two");
      await vi.advanceTimersByTimeAsync(1500);
      expect(getMessages).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("open shows the newest messages first, then prepends older chunks down to 200", async () => {
    const { api } = fakeApi(250, 10);
    const store = new ChatStore("s", api, cipher, noImages);
    const snapshots: number[][] = [];
    store.state.subscribe(() => snapshots.push(seqs(store)));
    await store.open(250);
    await settle(store);

    expect(snapshots[0]).toEqual(range(235, 244)); // first byte-capped page of the tail
    expect(snapshots[1]).toEqual(range(235, 250));
    // Each older chunk lands in a single update, newest chunk first.
    expect(snapshots.slice(2).map((s) => s[0])).toEqual([185, 135, 85, 51]);
    expect(seqs(store)).toEqual(range(51, 250));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 51 });
  });

  it("on a constrained link opens just the tail, then fetches older messages on demand", async () => {
    const { api, getMessages } = fakeApi(250, 100);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(250, true);
    await settle(store);
    expect(getMessages).toHaveBeenCalledOnce();
    expect(seqs(store)).toEqual(range(241, 250));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 241 });
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(41, 250));
  });

  it("detects a slow first response without network hints and keeps live catch-up intact", async () => {
    const { api, getMessages } = fakeApi(253, 100);
    const store = new ChatStore("s", api, cipher, noImages);
    vi.useFakeTimers();
    try {
      getMessages.mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 650));
        return { messages: range(235, 250).map(row), hasMore: false };
      });
      const opening = store.open(250);
      await vi.advanceTimersByTimeAsync(650);
      await opening;
      expect(store.meta.get()).toEqual({ loading: false, firstSeq: 235 });
      expect(getMessages).toHaveBeenCalledOnce();
      await store.catchUp();
      expect(seqs(store)).toEqual(range(235, 253));
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops speculative history after a large tail even without network hints", async () => {
    const { api, getMessages } = fakeApi(250, 100);
    getMessages.mockResolvedValueOnce({ messages: range(235, 250).map((i) => ({ ...row(i), content: "x".repeat(5000) })), hasMore: false });
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(250);
    await settle(store);
    expect(getMessages).toHaveBeenCalledOnce();
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 235 });
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(35, 250));
  });

  it("repairs a gap in a closed chat only when reopened", async () => {
    const { api, getMessages } = fakeApi(13, 20);
    getMessages.mockResolvedValueOnce({ messages: range(1, 10).map(row), hasMore: false });
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(10);
    store.setViewing(false);
    await store.onSocketMessage(row(13));
    expect(getMessages).toHaveBeenCalledOnce();
    store.setViewing(true);
    await store.catchUp();
    expect(seqs(store)).toEqual(range(1, 13));
    expect(getMessages).toHaveBeenCalledTimes(2);
  });

  it("catch-up resumes an initial load that failed midway", async () => {
    const { api } = fakeApi(10, 4, [2]);
    const store = new ChatStore("s", api, cipher, noImages);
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
    const store = new ChatStore("s", api, cipher, noImages);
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
    const store = new ChatStore("s", api, cipher, noImages);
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
    const store = new ChatStore("s", api, cipher, noImages);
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
    expect(getMessages.mock.calls.map((call) => call[1])).toEqual([434, 384, 334, 284, 250, 50, 0]);
  });

  it("does not skip older rows when byte caps split a range over 100 pages", async () => {
    const { api } = fakeApi(400, 1);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(400);
    await settle(store);
    await store.loadOlder();
    expect(seqs(store)).toEqual(range(1, 400));
  });

  it("resumes a stalled forward cursor and follows every byte-capped page without a known tail", async () => {
    const { api, getMessages } = fakeApi(105, 1);
    getMessages.mockResolvedValueOnce({ messages: [row(1)], hasMore: true })
      .mockResolvedValueOnce({ messages: [row(1)], hasMore: true });
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(undefined);
    expect(store.meta.get().error).toBe("Message history did not advance");
    await store.catchUp();
    expect(getMessages.mock.calls[2]?.[1]).toBe(1);
    expect(seqs(store)).toEqual(range(1, 105));
  });

  it("stops on a non-advancing page and keeps its retry boundary", async () => {
    const { api, getMessages } = fakeApi(400, 200);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(400);
    await settle(store);
    getMessages.mockResolvedValueOnce({ messages: [], hasMore: true });
    await store.loadOlder();
    expect(store.meta.get()).toMatchObject({ firstSeq: 201, error: "Message history did not advance" });
    await store.loadOlder();
    expect(store.meta.get().error).toBeUndefined();
    expect(seqs(store)).toEqual(range(1, 400));
  });

  it("Load earlier fills in after a failed backfill", async () => {
    const { api } = fakeApi(100, 100, [2]);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(100);
    await settle(store);
    expect(seqs(store)).toEqual(range(85, 100));
    expect(store.meta.get()).toMatchObject({ loading: false, firstSeq: 85 });

    await store.loadOlder();
    expect(seqs(store)).toEqual(range(1, 100));
    expect(store.meta.get().firstSeq).toBe(1);
  });

  it("catch-up resumes a backfill that failed", async () => {
    const { api } = fakeApi(100, 100, [2]);
    const store = new ChatStore("s", api, cipher, noImages);
    await store.open(100);
    await settle(store);
    expect(store.meta.get()).toMatchObject({ loading: false, firstSeq: 85 });

    await store.catchUp();
    await settle(store);
    expect(seqs(store)).toEqual(range(1, 100));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 1 });
  });

  it("loadOlder gathers split pages and prepends them at once", async () => {
    const { api } = fakeApi(450, 70);
    const store = new ChatStore("s", api, cipher, noImages);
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

describe("ChatStore images", () => {
  const image = (size: number) => ({ mime: "image/png", data: "A".repeat(size) });
  function setup(stored = async (_images: readonly unknown[]) => ["/tmp/happy-image-a1/image-1.png"]) {
    const sent: { content: string; localId: string }[] = [];
    const api = {
      getMessages: async () => ({ messages: [], hasMore: false }),
      sendMessage: async (_id: string, content: string, localId: string) => void sent.push({ content, localId }),
    } as unknown as ApiClient;
    const store = vi.fn(stored);
    const plain = { encrypt: async (v: unknown) => JSON.stringify(v) } as unknown as Cipher;
    return { sent, store, chat: new ChatStore("s", api, plain, store) };
  }

  it("sends what fits inline and names stored files for the rest", async () => {
    const { sent, store, chat } = setup();
    await chat.send("look", undefined, [image(1000)]);
    expect(store).not.toHaveBeenCalled();
    expect(JSON.parse(sent[0]!.content)).toMatchObject({ meta: { traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) as string } });
    expect((JSON.parse(sent[0]!.content) as { content: { type: string }[] }).content.map((b) => b.type)).toEqual(["text", "image"]);

    await chat.send("look", undefined, [image(MAX_MESSAGE_CONTENT)]);
    const record: unknown = JSON.parse(sent[1]!.content);
    expect(record).toMatchObject({ content: { type: "text", text: expect.stringMatching(/^look\n\n\[Image .*: \/tmp\/happy-image-a1\/image-1\.png\]$/) as string } });
    expect(normalizeRecord(record).items).toEqual([{ kind: "text", role: "user", text: "look", imageFiles: ["/tmp/happy-image-a1/image-1.png"] }]);
  });

  it("keeps the images of a failed send for the retry, under the same localId", async () => {
    let up = false;
    const { sent, chat } = setup(async () => {
      if (!up) throw new Error("asleep");
      return ["/tmp/happy-image-a1/image-1.png"];
    });
    await expect(chat.send("", undefined, [image(MAX_MESSAGE_CONTENT)])).rejects.toThrow("asleep");
    const failed = chat.state.get().pending[0]!;
    expect(failed).toMatchObject({ failed: true, images: [expect.any(String)] });
    expect(sent).toEqual([]);
    up = true;
    await chat.retry(failed.localId);
    expect(sent.map((m) => m.localId)).toEqual([failed.localId]);
  });

  it("refuses text the server would reject", async () => {
    const { sent, chat } = setup();
    await expect(chat.send("x".repeat(MAX_MESSAGE_CONTENT))).rejects.toThrow("too long");
    expect(sent).toEqual([]);
  });
});

describe("ChatStore compact wire", () => {
  const image = { mime: "image/png", data: "A".repeat(MAX_MESSAGE_CONTENT) };
  const uri = `happy-blob:${"ab".repeat(32)}?mime=image%2Fpng&bytes=5`;

  it("compresses and references images only while the agent reads that", async () => {
    let wire = true;
    const sent: { compact: boolean; content: unknown }[] = [];
    const api = {
      getMessages: async () => ({ messages: [], hasMore: false }),
      sendMessage: async (_id: string, content: string) => void sent.push(JSON.parse(content) as (typeof sent)[number]),
    } as unknown as ApiClient;
    const enc = { encrypt: async (v: { content: unknown }, compact = false) => JSON.stringify({ compact, content: v.content }) } as unknown as Cipher;
    const upload = vi.fn(async (images: readonly unknown[]) => images.map(() => uri as string | undefined));
    const chat = new ChatStore("s", api, enc, async () => ["/tmp/happy-image-a1/image-1.png"], { enabled: () => wire, upload });
    await chat.send("look", undefined, [image]);
    expect(sent[0]).toEqual({ compact: true, content: [{ type: "text", text: "look" }, { type: "image", source: { type: "happy-blob", media_type: "image/png", url: uri } }] });

    // The upload failed: too big for inline, so it goes into the session as before.
    upload.mockResolvedValueOnce([undefined]);
    await chat.send("look", undefined, [image]);
    expect(sent[1]).toMatchObject({ compact: true, content: { type: "text", text: expect.stringContaining("happy-image-a1") as string } });

    wire = false;
    await chat.send("look", undefined, [{ ...image, data: "AAAA" }]);
    expect(sent[2]).toMatchObject({ compact: false, content: [{ type: "text" }, { source: { type: "base64", data: "AAAA" } }] });
    expect(upload).toHaveBeenCalledTimes(2);
  });
});

describe("ChatStore live previews", () => {
  /** Opens packets after `delay` ms, as a slow inflate would. */
  const slow = { decrypt: async (s: string) => {
    const { delay, rec } = JSON.parse(s) as { delay: number; rec: unknown };
    await new Promise((r) => setTimeout(r, delay));
    return rec;
  } } as unknown as Cipher;
  const packet = (type: string, data: object, delay = 0) => JSON.stringify({ delay, rec: { role: "agent", content: { type, data } } });
  const codex = (data: object, delay = 0) => packet("codex", { type: "model-output", isStreaming: true, streamId: "a", ...data }, delay);
  const acp = (data: object) => packet("acp", { type: "message", ...data });
  const create = () => new ChatStore("s", { getMessages: async () => ({ messages: [], hasMore: false }) } as unknown as ApiClient, slow, noImages);
  const shown = (c: ChatStore) => [...c.state.get().previews.values()].map((p) => p.text);

  it("times only the first preview matching the encrypted send", async () => {
    tracer.clear();
    const api = { sendMessage: async () => ({ messages: [] }) } as unknown as ApiClient;
    const chat = new ChatStore("s", api, { ...slow, encrypt: async () => "encrypted" }, noImages);
    await chat.send("hello");
    const sendTraceId = tracer.recentSpans().find((s) => s.name === "chat.send")!.traceId;
    const samples = () => tracer.recentSpans().filter((s) => s.name === "chat.send_to_preview");
    await chat.onStream(codex({ fullText: "other", sendTraceId: "other" }));
    expect(samples()).toHaveLength(0);
    await chat.onStream(codex({ fullText: "first", sendTraceId }));
    await chat.onStream(codex({ fullText: "second", sendTraceId }));
    expect(samples().map((s) => s.traceId)).toEqual([sendTraceId]);
  });

  it("appends deltas in arrival order even when the snapshot opens last", async () => {
    const chat = create();
    await Promise.all([chat.onStream(codex({ n: 4, fullText: "Hel" }, 30)), chat.onStream(codex({ n: 5, delta: "lo" })), chat.onStream(codex({ n: 6, delta: " you" }))]);
    expect(shown(chat)).toEqual(["Hello you"]);
  });

  it("ignores deltas after a gap until the next snapshot, which always replaces", async () => {
    const chat = create();
    await chat.onStream(codex({ n: 2, delta: "lost start" }));
    expect(shown(chat)).toEqual([]);
    for (const d of [{ n: 3, fullText: "one two" }, { n: 5, delta: " four" }, { n: 6, delta: " five" }]) await chat.onStream(codex(d));
    expect(shown(chat)).toEqual(["one two"]);
    await chat.onStream(codex({ n: 7, fullText: "short" }));
    await chat.onStream(codex({ n: 8, delta: "er" }));
    expect(shown(chat)).toEqual(["shorter"]);
  });

  it("keeps ACP streams apart by parent and still takes plain snapshots", async () => {
    const chat = create();
    await chat.onStream(acp({ n: 1, message: "main" }));
    await chat.onStream(acp({ n: 1, message: "child", parentToolUseId: "t1" }));
    await chat.onStream(acp({ n: 2, delta: "!", parentToolUseId: "t1" }));
    await chat.onStream(acp({ n: 2, delta: "?" }));
    expect(shown(chat)).toEqual(["main?", "child!"]);
    await chat.onStream(packet("acp", { type: "turn-complete" }));
    await chat.onStream(acp({ message: "ab" }));
    await chat.onStream(acp({ message: "a" }));
    expect(shown(chat)).toEqual(["ab"]);
  });

  it("does not bring a preview back after its final row", async () => {
    const chat = create();
    await chat.open(0);
    const final = { id: "m1", seq: 1, localId: null, createdAt: 1, content: packet("acp", { type: "message", message: "done" }) };
    await Promise.all([chat.onStream(packet("acp", { type: "message", n: 1, message: "do" }, 30)), chat.onSocketMessage(final)]);
    expect(shown(chat)).toEqual([]);
  });
});

describe("ChatStore with a saved copy", () => {
  const saved = (from: number, to: number): CachedChat => ({ after: from - 1, through: to, rows: range(from, to).map(row) });
  const reopen = (api: ApiClient, copy: CachedChat | null) => new ChatStore("s", api, cipher, noImages, undefined, async () => copy);

  it("shows the copy before the server answers, then reads only what follows it", async () => {
    const { api, getMessages } = fakeApi(255, 500);
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const real = getMessages.getMockImplementation()!;
    getMessages.mockImplementation(async (...a) => (await held, real(...a)));
    const store = reopen(api, saved(51, 250));
    const opened = store.open(250);
    await vi.waitFor(() => expect(seqs(store)).toEqual(range(51, 250)));
    expect(store.meta.get()).toMatchObject({ loading: true, unconfirmed: true }); // not passed off as current
    answer();
    await opened;
    await settle(store);
    expect(seqs(store)).toEqual(range(51, 255));
    expect(store.meta.get()).toEqual({ loading: false, firstSeq: 51 });
    expect(getMessages.mock.calls.map((c) => c[1])).toEqual([249]); // one row of overlap
  });

  it("drops a copy of another history, but not what the socket brought or the user is sending", async () => {
    const { api } = fakeApi(40, 500);
    const copy = saved(1, 40);
    copy.rows = copy.rows.map((r) => ({ ...r, id: `old${r.seq}` }));
    const store = reopen(api, copy);
    store.state.update((s) => ({ ...s, pending: [{ localId: "p", text: "hi", createdAt: 1 }] }));
    const opened = store.open(40);
    await store.onSocketMessage(row(42));
    await opened;
    await settle(store);
    expect(store.state.get().messages.map((m) => m.id)).toEqual([...range(1, 40), 42].map((q) => `m${q}`));
    expect(store.state.get().pending).toHaveLength(1);
  });

  it("starts from the newest messages when the copy is far behind", async () => {
    const { api, getMessages } = fakeApi(500, 500);
    const store = reopen(api, saved(1, 200));
    await store.open(500);
    await settle(store);
    expect(getMessages.mock.calls[0]?.[1]).toBe(484);
    expect(seqs(store)).toEqual(range(301, 500));
  });

  it("checks the copy again after a failed first read, and saves nothing until then", async () => {
    const { api, getMessages } = fakeApi(12, 500, [1]);
    const store = reopen(api, saved(1, 10));
    await store.open(10);
    expect(store.meta.get().error).toMatch(/stalled/);
    expect(seqs(store)).toEqual(range(1, 10));
    expect(store.snapshot()).toBeNull();
    await store.catchUp();
    expect(getMessages.mock.calls.map((c) => c[1])).toEqual([9, 9]);
    expect(seqs(store)).toEqual(range(1, 12));
  });

  it("saves the newest 200 rows up to the first gap, once", async () => {
    const { api, getMessages } = fakeApi(250, 500);
    const store = reopen(api, null);
    await store.open(250);
    await settle(store);
    getMessages.mockRejectedValue(new Error("offline"));
    await store.onSocketMessage(row(251));
    await store.onSocketMessage(row(260)); // 252 to 259 never came
    const copy = store.snapshot()!;
    expect([copy.after, copy.through, copy.rows.map((r) => r.seq)]).toEqual([51, 251, range(52, 251)]);
    expect(store.snapshot()).toBeNull();
  });

  it("a read ahead of the socket never delays or replaces the catch-up", async () => {
    const { api, getMessages } = fakeApi(10, 500);
    const store = reopen(api, null);
    await store.open(10);
    getMessages.mockImplementationOnce((_id, _after, _limit, signal?: AbortSignal) => new Promise((_, no) => signal!.addEventListener("abort", () => no(signal!.reason as Error))));
    store.readAhead();
    store.readAhead(); // a wake fires several events
    await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2));
    await store.catchUp();
    expect(getMessages).toHaveBeenCalledTimes(3);
    expect(store.meta.get().error).toBeUndefined();
  });
});
