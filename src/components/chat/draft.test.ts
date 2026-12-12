import { describe, expect, it, vi } from "vitest";
import { MAX_TOTAL_BASE64, prepareImage } from "./attachments";
import { imageDraft } from "./draft";

vi.mock("./attachments", async (load) => ({
  ...await load<typeof import("./attachments")>(),
  prepareImage: vi.fn(async (file: Blob) => {
    const data = await file.text();
    if (!data) throw new Error("Invalid image");
    return { url: "preview", mime: "image/png", data };
  }),
}));

const files = (...names: string[]) => names.map((name) => new Blob([name]));

describe("composer image drafts", () => {
  it("reserves six slots across overlapping batches, in order, even while switching sessions", async () => {
    vi.mocked(prepareImage).mockClear();
    const login = {};
    const draft = imageDraft(login, "s1");
    const a = draft.add(files("a", "b"));
    expect(imageDraft(login, "s1")).toBe(draft);
    const b = draft.add(files("c", "d", "e", "f", "g", "h"));
    expect(draft.state.get().pending).toBe(6);
    await a;
    expect(draft.state.get().pending).toBeGreaterThan(0);
    expect(await b).toEqual({ skipped: 2, failed: 0 });
    expect(prepareImage).toHaveBeenCalledTimes(6);
    expect(draft.state.get().pending).toBe(0);
    expect(draft.state.get().images.map((i) => i.data).join("")).toBe("abcdef");
    expect(imageDraft(login, "s2").state.get().images).toEqual([]);
    expect(imageDraft({}, "s1").state.get().images).toEqual([]);
  });

  it("keeps valid images when siblings fail, and respects removals during preparation", async () => {
    const login = {};
    const draft = imageDraft(login, "s");
    await draft.add(files("old"));
    const adding = draft.add(files("a", "", "b", "x".repeat(MAX_TOTAL_BASE64)));
    draft.remove(0);
    expect(await adding).toEqual({ skipped: 1, failed: 1 });
    expect(draft.state.get().images.map((i) => i.data)).toEqual(["a", "b"]);
    draft.clear();
    expect(imageDraft(login, "s").state.get().images).toEqual([]);
  });

  it("bounds retained drafts and ignores an evicted draft finishing late", async () => {
    const login = {};
    const adding = [..."abcdef"].map((key) => imageDraft(login, key).add(files(key)));
    await Promise.all(adding);
    expect(imageDraft(login, "a").state.get().images).toEqual([]);
    for (const key of "bcdef") expect(imageDraft(login, key).state.get().images[0]?.data).toBe(key);
  });
});
