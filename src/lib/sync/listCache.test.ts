import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { SessionRow } from "../api/schemas";
import { changedSinceFor, checkRows, earlyRows, fillKnown, knownVersions, likelyListed, DELTA_OVERLAP_MS, FULL_SYNC_MS, ListCache, mergeRows } from "./listCache";

const row = (id: string, o: Partial<SessionRow> = {}): SessionRow => ({
  id,
  seq: 1,
  metadata: `m-${id}`,
  metadataVersion: 1,
  agentState: "",
  agentStateVersion: 0,
  active: true,
  archived: false,
  lifecycleStateCleartext: "",
  activeAt: 0,
  createdAt: 0,
  updatedAt: 1000,
  ...o,
});
const map = (...rs: SessionRow[]) => new Map(rs.map((r) => [r.id, r]));

describe("changedSinceFor", () => {
  it("asks for a full listing when never synced or due", () => {
    expect(changedSinceFor({ rows: map(row("a")), fullAt: 0 }, 5000)).toBeUndefined();
    expect(changedSinceFor({ rows: map(row("a")), fullAt: 1 }, 2 + FULL_SYNC_MS)).toBeUndefined();
  });
  it("reaches back from the newest row", () => {
    const rows = map(row("a", { updatedAt: DELTA_OVERLAP_MS + 10 }), row("b", { updatedAt: 3 }));
    expect(changedSinceFor({ rows, fullAt: 1 }, 2)).toBe(10);
  });
});

describe("known versions", () => {
  const held = [row("a", { metadataVersion: 7, agentState: "S", agentStateVersion: 3, dataEncryptionKey: "K" }), row("lite", { metadataVersion: 2 }), row("bare", { metadata: "" })];

  it("claims only what is held", () => {
    expect(knownVersions(held)).toEqual({ a: { metadataVersion: 7, agentStateVersion: 3 }, lite: { metadataVersion: 2 } });
  });

  it("puts back what was left out, key included, and nothing of another version", () => {
    const bare = { metadata: "", dataEncryptionKey: null, agentState: "" };
    const [same, moved, gone] = fillKnown(
      [
        row("a", { ...bare, metadataVersion: 7, agentStateVersion: 3 }),
        row("a", { metadata: "new", metadataVersion: 8, dataEncryptionKey: "K", agentState: "", agentStateVersion: 4 }),
        row("x", bare),
      ],
      held,
    );
    expect(same).toMatchObject({ metadata: "m-a", dataEncryptionKey: "K", agentState: "S" });
    expect(moved).toMatchObject({ metadata: "new", agentState: "" }); // a cleared state stays cleared
    expect(gone).toMatchObject(bare);
  });

  it("names live and recently changed sessions only", () => {
    const rows = [row("live"), row("changed", { active: false, updatedAt: 60 }), row("old", { active: false, updatedAt: 40 })];
    expect(likelyListed(rows, 50).map((r) => r.id)).toEqual(["live", "changed"]);
  });
});

describe("mergeRows", () => {
  it("a listing does not undo metadata the socket brought meanwhile", () => {
    const out = mergeRows(map(row("a", { metadata: "socket", metadataVersion: 5 })), [row("a", { metadataVersion: 4, seq: 9 })], null, false);
    expect(out.get("a")).toMatchObject({ metadata: "socket", metadataVersion: 5, seq: 9 });
  });

  it("a full listing drops rows it no longer has; a delta keeps them", () => {
    const prev = map(row("a"), row("gone"));
    expect([...mergeRows(prev, [row("a")], null, true).keys()]).toEqual(["a"]);
    expect([...mergeRows(prev, [row("a")], null, false).keys()].sort()).toEqual(["a", "gone"]);
  });

  it("keeps a live session's omitted agentState, drops a dead one's", () => {
    const prev = map(row("live", { agentState: "S", agentStateVersion: 4 }), row("dead", { agentState: "S", agentStateVersion: 4 }));
    const out = mergeRows(prev, [row("live"), row("dead", { active: false })], null, false);
    expect(out.get("live")).toMatchObject({ agentState: "S", agentStateVersion: 4 });
    expect(out.get("dead")).toMatchObject({ agentState: "", agentStateVersion: 0 });
  });

  it("live rows bring agentState and stamps, but not older metadata", () => {
    const listed = row("a", { metadata: "new", metadataVersion: 3, lastSeq: 5 });
    const live = row("a", { metadata: "old", metadataVersion: 2, agentState: "S", agentStateVersion: 7, lastSeq: 9, lastMessage: { seq: 9, createdAt: 42 } });
    expect(mergeRows(new Map(), [listed], [live], true).get("a")).toMatchObject({
      metadata: "new",
      metadataVersion: 3,
      agentState: "S",
      agentStateVersion: 7,
      lastSeq: 9,
      lastMessage: { seq: 9, createdAt: 42 },
    });
  });

  it("live rows never add sessions the listing lacks", () => {
    expect(mergeRows(new Map(), [], [row("a")], true).size).toBe(0);
  });

  it("keeps a known message stamp the lite row leaves out", () => {
    const prev = map(row("a", { lastSeq: 3, lastMessage: { seq: 3, createdAt: 7 } }));
    expect(mergeRows(prev, [row("a", { lastSeq: 4 })], null, false).get("a")?.lastMessage).toEqual({ seq: 3, createdAt: 7 });
  });
});

describe("checkRows", () => {
  const id = (rid: string, o: Partial<SessionRow> = {}) => row(rid, { metadata: "", ...o });

  it("drops rows the server no longer lists, except ones this pass just fetched", () => {
    const rows = map(row("a"), row("gone"), row("new"));
    const c = checkRows(rows, [id("a")], new Set(["new"]));
    expect([...c.rows.keys()].sort()).toEqual(["a", "new"]);
    expect(c.refetch).toEqual([]);
  });

  it("asks to re-read unknown rows and rows with newer metadata", () => {
    const c = checkRows(map(row("a", { metadataVersion: 2 })), [id("a", { metadataVersion: 3 }), id("b")], new Set());
    expect(c.refetch).toEqual(["a", "b"]);
    expect(c.rows.get("a")?.metadata).toBe("m-a");
  });

  it("takes new messages and flags from the cheap columns, keeping the ciphertext", () => {
    const rows = map(row("a", { lastSeq: 3, agentState: "S", agentStateVersion: 2 }), row("b", { lastSeq: 1 }));
    const c = checkRows(rows, [id("a", { lastSeq: 7, active: false }), id("b", { lastSeq: 1 })], new Set());
    expect([...c.changed]).toEqual(["a"]);
    expect(c.rows.get("a")).toMatchObject({ lastSeq: 7, active: false, metadata: "m-a", agentState: "" });
    expect(c.rows.get("b")).toBe(rows.get("b"));
  });
});

describe("earlyRows", () => {
  const item = (id: string, archived: boolean, parent?: string) => ({ id, archived, meta: { parentSessionId: parent } });
  const old = Array.from({ length: 400 }, (_, i) => item(`old${i}`, true));

  it("names what is not archived, with whole trees around it", () => {
    const tree = [item("live", false, "mid"), item("mid", true, "top"), item("top", true), item("aunt", true, "top"), item("kid", true, "live"), item("other", true, "gone"), item("p", true), item("c", true, "p")];
    const { ids, kin } = earlyRows([...old, ...tree])!;
    expect(ids).toEqual(["live"]);
    expect(kin.sort()).toEqual(["aunt", "kid", "mid", "top"]);
  });
  it("survives parent cycles", () => {
    expect(earlyRows([...old, item("a", false, "b"), item("b", true, "a"), item("me", false, "me")])!.ids).toEqual(["a", "me"]);
  });
  it("is not worth it for a short list or when most is current", () => {
    expect(earlyRows(old.slice(0, 200))).toBeNull();
    expect(earlyRows(old.map((s, i) => ({ ...s, archived: i % 3 === 0 })))).toBeNull();
  });
});

describe("ListCache", () => {
  const noKey = async () => undefined;

  it("reads back rows and resealed keys, for their owner only", async () => {
    const rows = map(row("a", { dataEncryptionKey: "wrap-a" }), row("b"));
    const key = new Uint8Array([1, 2, 3]);
    await new ListCache("me").save(7, rows, async (r) => (r.dataEncryptionKey ? key : undefined));
    const got = await new ListCache("me").load();
    expect(got?.fullAt).toBe(7);
    expect(got?.rows).toEqual(rows);
    expect([...got!.keys.keys()]).toEqual(["wrap-a"]);
    expect(Array.from(got!.keys.get("wrap-a")!)).toEqual([1, 2, 3]);
    expect(await new ListCache("other").load()).toBeNull();
  });

  it("a new owner's first save leaves nothing of the old list", async () => {
    await new ListCache("me").save(1, map(row("a"), row("b")), noKey);
    const other = new ListCache("other");
    await other.load();
    await other.save(1, map(row("c")), noKey);
    expect([...(await new ListCache("other").load())!.rows.keys()]).toEqual(["c"]);
  });

  it("a refresh writes the rows that changed, not the list", async () => {
    const rows = map(...Array.from({ length: 1000 }, (_, i) => row(`s${i}`)));
    await new ListCache("me").save(1, rows, noKey);
    const cache = new ListCache("me");
    const loaded = (await cache.load())!;
    const next = mergeRows(loaded.rows, [row("s5", { metadata: "new", metadataVersion: 2 })], null, false);
    next.delete("s9");
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    try {
      await cache.save(2, next, noKey);
      expect(put).toHaveBeenCalledTimes(2); // the row and the head
    } finally {
      put.mockRestore();
    }
    const got = (await new ListCache("me").load())!;
    expect(got.rows.size).toBe(999);
    expect(got.rows.get("s5")?.metadata).toBe("new");
    expect(got.fullAt).toBe(2);
  });

  it("reads the rows named first on their own, then all of a long list", async () => {
    const rows = map(...Array.from({ length: 612 }, (_, i) => row(`r${i}`)));
    const names = { ids: ["r7", "deleted since"], kin: new TextEncoder().encode(JSON.stringify(["r500"])) };
    const unseal = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as string[];
    await new ListCache("me").save(5, rows, async () => undefined, names);
    const again = new ListCache("me");
    expect((await again.loadEarly(unseal))!.rows.map((r) => r.id)).toEqual(["r7", "r500"]);
    expect(await new ListCache("someone else").loadEarly(unseal)).toBeNull();
    expect((await again.loadRow("r9"))!.row.id).toBe("r9");
    expect(await new ListCache("someone else").loadRow("r9")).toBeNull();
    const all = (await again.load())!;
    expect([...all.rows.keys()].sort()).toEqual([...rows.keys()].sort());
    // A save that does not know better keeps them; one that does replaces them.
    await again.save(6, all.rows, async () => undefined);
    expect((await new ListCache("me").loadEarly(unseal))!.rows).toHaveLength(2);
    await again.save(7, all.rows, async () => undefined, null);
    expect(await new ListCache("me").loadEarly(unseal)).toBeNull();
  });
});
