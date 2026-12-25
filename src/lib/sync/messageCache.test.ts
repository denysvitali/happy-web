import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetDevice, saveCredentials, tx } from "../auth/storage";
import { markDecrypted } from "../decrypted";
import { MessageCache, type CachedChat } from "./messageCache";

const chat = (from: number, to: number, size = 10): CachedChat => ({
  after: from - 1,
  through: to,
  rows: Array.from({ length: to - from + 1 }, (_, i) => ({ id: `m${from + i}`, seq: from + i, localId: null, createdAt: from + i, content: "c".repeat(size) })),
});
const link = () => saveCredentials({ serverUrl: "https://a", token: "t", secret: markDecrypted(new Uint8Array(32)) });
const keys = () => tx("cache", "readonly", (s) => s.getAllKeys());

describe("MessageCache", () => {
  beforeEach(async () => {
    await forgetDevice();
    await link();
  });

  it("gives a chat back after a reload, and only to its owner", async () => {
    await new MessageCache("me").save("s", chat(5, 9));
    expect(await new MessageCache("me").load("s")).toEqual(chat(5, 9));
    expect(await new MessageCache("me").load("other")).toBeNull();
    expect(await new MessageCache("them").load("s")).toBeNull();
    // Another account's first save drops what the last one left.
    await new MessageCache("them").save("x", chat(1, 2));
    expect(await new MessageCache("me").load("s")).toBeNull();
    expect(await keys()).toEqual(["chats", ["chat", "x"]]);
  });

  it("drops the chats saved longest ago past its size, and deleted sessions", async () => {
    const cache = new MessageCache("me");
    for (const id of ["a", "b", "c"]) {
      await cache.save(id, chat(1, 10), 250);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(await keys()).toEqual(["chats", ["chat", "b"], ["chat", "c"]]);
    await cache.prune((id) => id !== "b");
    expect(await keys()).toEqual(["chats", ["chat", "c"]]);
    expect(await cache.load("b")).toBeNull();
  });

  it("writes nothing once this device is forgotten or the account stopped", async () => {
    const other = new MessageCache("me"); // another tab, still open
    await forgetDevice();
    await other.save("s", chat(1, 2));
    expect(await keys()).toEqual([]);
    await link();
    const cache = new MessageCache("me");
    const saving = cache.save("s", chat(1, 2));
    cache.stop();
    await saving;
    expect(await keys()).toEqual([]);
  });

  it("ignores a damaged copy", async () => {
    const cache = new MessageCache("me");
    await cache.save("s", chat(1, 2));
    await tx("cache", "readwrite", (s) => s.put({ after: 0, rows: "?" }, ["chat", "s"]));
    expect(await cache.load("s")).toBeNull();
  });
});
