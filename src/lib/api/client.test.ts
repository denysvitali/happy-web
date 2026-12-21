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
