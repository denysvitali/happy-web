import "fake-indexeddb/auto";
import nacl from "tweetnacl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resultParts } from "@/components/chat/tools/format";
import { ApiClient } from "../api/client";
import { HttpError } from "../api/http";
import { forgetDevice, saveCredentials, type StoredCredentials } from "../auth/storage";
import { encodeBase64 } from "../crypto/base64";
import type { Cipher } from "../crypto/cipher";
import { decryptLegacyBytes, encryptLegacyBytes } from "../crypto/primitives";
import { cacheBlob, cachedBlob } from "./blobCache";
import { blobUri, parseBlobUri } from "./blobRef";
import { loadBlob, retryBlob, uploadImages } from "./blobs";
import { normalizeRecord } from "./normalize";

const key = nacl.randomBytes(32);
const cipher = {
  openBytes: async (b: Uint8Array) => decryptLegacyBytes(b, key),
  sealBytes: async (b: Uint8Array) => encryptLegacyBytes(b, key),
} as unknown as Cipher;

function fakeServer(put?: () => Promise<void>) {
  const stored = new Map<string, Uint8Array>();
  const api = {
    putBlob: vi.fn(async (_s: string, id: string, b: Uint8Array) => {
      await put?.();
      stored.set(id, b);
    }),
    getBlob: vi.fn(async (_s: string, id: string) => {
      const b = stored.get(id);
      if (!b) throw new HttpError(404, "/v3/query/blob", "");
      return b;
    }),
  };
  return { stored, spy: api, api: api as unknown as ApiClient };
}
const image = (n = 20_000) => ({ mime: "image/png", data: encodeBase64(nacl.randomBytes(n)), width: 1280, height: 720 });

beforeEach(async () => {
  await forgetDevice();
  await saveCredentials({ serverUrl: "https://x", token: "t", secret: key } as StoredCredentials);
});

describe("blob references", () => {
  const id = "ab".repeat(32);
  const uri = `happy-blob:${id}?mime=image%2Fjpeg&w=1280&h=720&bytes=81234`;

  it("round-trips the URI and refuses malformed ones", () => {
    expect(parseBlobUri(uri)).toEqual({ id, mime: "image/jpeg", width: 1280, height: 720 });
    expect(blobUri(parseBlobUri(uri)!, 81234)).toBe(uri);
    expect(parseBlobUri(`happy-blob:${id}?mime=image/webp`)).toEqual({ id, mime: "image/webp" });
    for (const bad of [`happy-blob:${id}`, `happy-blob:${id}?mime=text/html`, `happy-blob:abc?mime=image/png`, `https://x/?mime=image/png`, 5]) expect(parseBlobUri(bad)).toBeUndefined();
  });

  it("are recognised in every place an image can be", () => {
    const source = { type: "happy-blob", media_type: "image/jpeg", url: uri };
    expect(normalizeRecord({ role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source }] }).items).toEqual([{ kind: "text", role: "user", text: "hi", images: [uri] }]);
    for (const block of [{ type: "image", source }, { type: "image", mimeType: "image/jpeg", uri }, { type: "input_image", image_url: uri }, { type: "image_url", image_url: { url: uri } }, uri]) {
      expect(resultParts([block])).toMatchObject([{ kind: "image", url: uri }]);
    }
    expect(resultParts(uri)).toMatchObject([{ kind: "image", url: uri }]);
    expect(resultParts([{ type: "input_image", image_url: "data:image/png;base64,AAAA" }])).toMatchObject([{ kind: "image", url: "data:image/png;base64,AAAA" }]);
    expect(resultParts([{ type: "image", source: { type: "url", url: "https://evil.test/x.png" } }])).toEqual([{ kind: "image", mime: "image" }]);
  });
});

describe("blob transfer", () => {
  it("uploads sealed images, keeps small ones inline and reads its own from disk", async () => {
    const { api, spy, stored } = fakeServer();
    const big = image();
    const [uri, small] = await uploadImages(api, cipher, "s", [big, image(100)]);
    expect(small).toBeUndefined();
    const ref = parseBlobUri(uri)!;
    expect(ref).toMatchObject({ mime: "image/png", width: 1280, height: 720 });
    expect(encodeBase64(stored.get(ref.id)!)).not.toContain(big.data.slice(0, 40));
    expect(await loadBlob(api, cipher, "s", ref)).toBe(`data:image/png;base64,${big.data}`);
    expect(spy.getBlob).not.toHaveBeenCalled();
    await forgetDevice();
    expect(await loadBlob(api, cipher, "s", ref)).toBe(`data:image/png;base64,${big.data}`);
    expect(spy.getBlob).toHaveBeenCalledTimes(1);
  });

  it("falls back to inline after a failure and sends the same bytes on retry", async () => {
    let up = false;
    const { api, spy } = fakeServer(() => (up ? Promise.resolve() : Promise.reject(new TypeError("offline"))));
    const images = [image(), image()];
    expect(await uploadImages(api, cipher, "s", images)).toEqual([undefined, undefined]);
    expect(spy.putBlob).toHaveBeenCalledTimes(1);
    up = true;
    const uris = await uploadImages(api, cipher, "s", images);
    expect(uris.every((u) => parseBlobUri(u))).toBe(true);
    expect(spy.putBlob.mock.calls[1]).toEqual(spy.putBlob.mock.calls[0]);
    await uploadImages(api, cipher, "s", images);
    expect(spy.putBlob).toHaveBeenCalledTimes(3);
  });

  it("refuses bytes that do not match the reference, for good", async () => {
    const { api, stored } = fakeServer();
    const ref = { id: "ab".repeat(32), mime: "image/png" };
    const missing: unknown = await loadBlob(api, cipher, "s", ref).catch((e: unknown) => e);
    expect(retryBlob(missing)).toBe(true);
    stored.set(ref.id, encryptLegacyBytes(new Uint8Array(10), key));
    const wrong: unknown = await loadBlob(api, cipher, "s", ref).catch((e: unknown) => e);
    expect(String(wrong)).toContain("does not match");
    expect(retryBlob(wrong)).toBe(false);
    expect(await cachedBlob(ref.id)).toBeUndefined();
  });

  it("downloads three at a time and lets go of the ones no longer wanted", async () => {
    const started: (() => void)[] = [];
    const bytes = encryptLegacyBytes(new Uint8Array(1), key);
    const api = { getBlob: () => new Promise<Uint8Array>((r) => started.push(() => r(bytes))) } as unknown as ApiClient;
    const stop = new AbortController();
    const load = (i: number, signal?: AbortSignal) => loadBlob(api, cipher, "s", { id: String(i).padStart(64, "0"), mime: "image/png" }, signal).catch((e: unknown) => String(e));
    const all = [load(1), load(2), load(3)];
    await vi.waitFor(() => expect(started).toHaveLength(3));
    const dropped = load(4, stop.signal);
    all.push(load(5));
    await new Promise((r) => setTimeout(r, 20));
    stop.abort();
    expect(await dropped).toContain("Abort");
    expect(started).toHaveLength(3);
    started[0]!();
    await vi.waitFor(() => expect(started).toHaveLength(4));
    started.slice(1).forEach((s) => s());
    expect(await Promise.all(all)).toHaveLength(4);
  });
});

describe("blob cache", () => {
  it("drops the least recently used blobs past its limit", async () => {
    const now = vi.spyOn(Date, "now");
    let t = 1000;
    now.mockImplementation(() => t++);
    const blob = () => new Uint8Array(400);
    await cacheBlob("a", blob(), 1000);
    await cacheBlob("b", blob(), 1000);
    expect(await cachedBlob("a")).toHaveLength(400);
    await cacheBlob("c", blob(), 1000);
    expect(await cachedBlob("b")).toBeUndefined();
    expect(await cachedBlob("a")).toHaveLength(400);
    now.mockRestore();
  });

  it("is deleted with the device's credentials and not refilled afterwards", async () => {
    await cacheBlob("a", new Uint8Array(4));
    await forgetDevice();
    await cacheBlob("b", new Uint8Array(4));
    expect([await cachedBlob("a"), await cachedBlob("b")]).toEqual([undefined, undefined]);
  });
});

describe("ApiClient blobs", () => {
  it("puts raw bytes and stops asking a server without the route", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    const api = new ApiClient("https://x.test", "t");
    const bytes = new Uint8Array([1, 2, 3]);
    await api.putBlob("s/1", "aa", bytes);
    const [url, init] = fetched.mock.calls[0]!;
    expect(String(url)).toBe("https://x.test/v3/sessions/s%2F1/blobs/aa");
    expect(init).toMatchObject({ method: "PUT", body: bytes, headers: { "Content-Type": "application/octet-stream" } });
    fetched.mockImplementation(async () => new Response("{}", { status: 404 }));
    await expect(api.putBlob("s", "aa", bytes)).rejects.toThrow("404");
    await expect(api.putBlob("s", "aa", bytes)).rejects.toThrow("does not store");
    expect(fetched).toHaveBeenCalledTimes(2);
    fetched.mockRestore();
  });
});
