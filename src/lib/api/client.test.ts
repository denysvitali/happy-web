import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => void vi.unstubAllGlobals());

/** GET /v2/sessions with keyset cursors, clamping `limit` like the server's clampLimit. */
function server(total: number, maxLimit: number) {
  const calls: URL[] = [];
  const row = (i: number) => ({ id: `s${i}`, seq: 1, metadata: "", metadataVersion: 1, agentState: "", agentStateVersion: 0, active: false, activeAt: 1, createdAt: 1, updatedAt: 1 });
  vi.stubGlobal("fetch", async (url: URL) => {
    calls.push(url);
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const to = Math.min(total, from + Math.min(Number(url.searchParams.get("limit")), maxLimit));
    const sessions = Array.from({ length: to - from }, (_, i) => row(from + i));
    return new Response(JSON.stringify({ sessions, nextCursor: to < total ? String(to) : null, hasNext: to < total }));
  });
  return calls;
}

describe("listSessionIds", () => {
  const ids = Array.from({ length: 4600 }, (_, i) => `s${i}`);

  it("reads every bare row in one request", async () => {
    const calls = server(4600, 5000);
    const rows = await new ApiClient("https://h.example", "t").listSessionIds();
    expect(rows?.map((r) => r.id)).toEqual(ids);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.searchParams.get("omit")).toBe("metadata,agentState,lastMessage");
  });

  it("follows the cursor on older servers that cap pages at 200", async () => {
    const calls = server(4600, 200);
    const rows = await new ApiClient("https://h.example", "t").listSessionIds();
    expect(rows?.map((r) => r.id)).toEqual(ids);
    expect(calls).toHaveLength(23);
  });
});

/** Messages 1..`total` per session; `routes` false answers 404 like servers before /v3/query. */
function messageServer(routes: boolean, total = 5, maxPages = 100) {
  const calls: string[] = [];
  const page = (id: string, after: number, limit: number) => {
    const messages = Array.from({ length: total }, (_, i) => i + 1).filter((n) => n > after).slice(0, limit).map((seq) => ({ id: `${id}-${seq}`, seq, content: "c", createdAt: 1 }));
    return { messages, hasMore: (messages.at(-1)?.seq ?? total) < total };
  };
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`);
    if (url.pathname === "/v3/query/messages" && routes) {
      const { queries } = JSON.parse(init.body as string) as { queries: { sessionId: string; afterSeq: number; limit: number }[] };
      const results = queries.map((q, i) => {
        if (q.sessionId === "gone") return { status: 404, messages: [], hasMore: false };
        return i < maxPages ? { status: 200, ...page(q.sessionId, q.afterSeq, q.limit) } : { status: 200, messages: [], hasMore: false, skipped: true };
      });
      return new Response(JSON.stringify({ results }));
    }
    const m = /^\/v3\/sessions\/(.+)\/messages$/.exec(url.pathname);
    if (!m || m[1] === "gone") return new Response('{"error":"Not Found"}', { status: 404 });
    return new Response(JSON.stringify(page(m[1]!, Number(url.searchParams.get("after_seq")), Number(url.searchParams.get("limit")))));
  });
  return calls;
}

describe("message pages", () => {
  const seqs = (p: { messages: { seq: number }[] }) => p.messages.map((m) => m.seq);

  it("bounds unread batches without reducing the foreground page size", async () => {
    const budgets: number[][] = [];
    vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
      const { queries } = JSON.parse(init.body as string) as { queries: { maxBytes: number }[] };
      budgets.push(queries.map((q) => q.maxBytes));
      return new Response(JSON.stringify({ results: queries.map(() => ({ status: 200, messages: [], hasMore: true })) }));
    });
    const api = new ApiClient("https://h.example", "t");
    const queries = Array.from({ length: 9 }, (_, i) => ({ sessionId: String(i), afterSeq: 0, limit: 200 }));
    const received: string[] = [];
    await api.readPages(queries, async (q, page) => {
      expect(page.hasMore).toBe(true);
      received.push(q.sessionId);
    }, "unread");
    expect(received).toEqual(queries.map((q) => q.sessionId));
    expect(budgets.map((batch) => batch.length)).toEqual([4, 4, 1]);
    expect(budgets.flat().every((size) => size === 48 * 1024)).toBe(true);
    await api.getMessages("a", 0);
    expect(budgets.at(-1)).toEqual([256 * 1024]);
  });

  it("reads one page from the fixed URL", async () => {
    const calls = messageServer(true);
    const api = new ApiClient("https://h.example", "t");
    await api.readPages([{ sessionId: "b", afterSeq: 4, limit: 1 }], async () => undefined);
    calls.length = 0;
    const page = await api.getMessages("a", 2, 2);
    expect(seqs(page)).toEqual([3, 4]);
    expect(page.hasMore).toBe(true);
    expect(calls).toEqual(["POST /v3/query/messages"]);
  });

  it("asks an older server for the route once, and never while a chat waits", async () => {
    const calls = messageServer(false);
    const api = new ApiClient("https://h.example", "t");
    expect(seqs(await api.getMessages("a", 3))).toEqual([4, 5]);
    for (let i = 0; i < 2; i++) await api.readPages([{ sessionId: "b", afterSeq: 4, limit: 1 }], async () => undefined);
    expect(seqs(await api.getMessages("a", 4))).toEqual([5]);
    const get = (id: string) => `GET /v3/sessions/${id}/messages`;
    expect(calls).toEqual([get("a"), "POST /v3/query/messages", get("b"), get("b"), get("a")]);
  });

  it("reports a missing session as its GET would", async () => {
    messageServer(true);
    const api = new ApiClient("https://h.example", "t");
    await api.readPages([{ sessionId: "a", afterSeq: 4, limit: 1 }], async () => undefined);
    await expect(api.getMessages("gone", 0)).rejects.toMatchObject({ status: 404, path: "/v3/sessions/gone/messages" });
  });

  it.each([
    ["in one batch", true, 100, 1],
    ["again when the server skipped some", true, 2, 2],
    ["one by one on older servers", false, 100, 6],
  ])("reads many pages %s", async (_, routes, maxPages, requests) => {
    const calls = messageServer(routes, 5, maxPages);
    const got = new Map<string, number[]>();
    const queries = ["a", "b", "gone", "c", "d"].map((sessionId) => ({ sessionId, afterSeq: 4, limit: 10 }));
    await new ApiClient("https://h.example", "t").readPages(queries, async (q, page) => void got.set(q.sessionId, seqs(page)));
    expect([...got.keys()].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...got.values()].every((v) => v.length === 1 && v[0] === 5)).toBe(true);
    expect(calls).toHaveLength(requests);
  });
});

describe("listActiveSessions", () => {
  it("names what it knows, and falls back to the full rows for good on servers without the route", async () => {
    const calls: string[] = [];
    let status = 200;
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push(`${init.method} ${url.pathname} ${(init.body as string | null) ?? ""}`.trim());
      if (url.pathname.startsWith("/v3") && status !== 200) return new Response("{}", { status });
      return new Response('{"sessions":[]}');
    });
    const known = { a: { metadataVersion: 7 } };
    const api = new ApiClient("https://h.example", "t");
    await api.listActiveSessions(known);
    expect(calls).toEqual([`POST /v3/query/sessions/active ${JSON.stringify({ limit: 200, omit: "lastMessage", known })}`]);
    calls.length = 0;
    status = 404;
    await api.listActiveSessions(known);
    await api.listActiveSessions(known);
    expect(calls.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual(["POST /v3/query/sessions/active", "GET /v2/sessions/active", "GET /v2/sessions/active"]);
  });

  it("reports a server error instead of taking it for an old server", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    await expect(new ApiClient("https://h.example", "t").listActiveSessions({})).rejects.toThrow("500");
  });
});

it("distinguishes an unchanged KV entry from a deleted or updated one", async () => {
  const api = new ApiClient("https://h.example", "t");
  const fetch = vi.fn(async (url: URL) => {
    expect(url.searchParams.get("knownVersion")).toBe("0");
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await api.getKv("read-state", undefined, 0)).toBeUndefined();
  fetch.mockResolvedValueOnce(new Response("{}", { status: 404 }));
  expect(await api.getKv("read-state", undefined, 0)).toBeNull();
  const entry = { key: "read-state", version: 1, value: "ciphertext" };
  fetch.mockResolvedValueOnce(new Response(JSON.stringify(entry)));
  expect(await api.getKv("read-state", undefined, 0)).toEqual({ version: 1, value: entry.value });
});
