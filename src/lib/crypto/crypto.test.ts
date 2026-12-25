import { afterEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import keyTree from "./__fixtures__/key-tree-vectors.json";
import vectors from "./__fixtures__/go-vectors.json";
import { decodeBase64, decodeBase64Url, decodeHex, encodeBase64, encodeBase64Url, encodeHex } from "./base64";
import { compress, COMPRESSED, inflate } from "./compress";
import { deriveAccountKeys, deriveKey, openDataEncryptionKey } from "./keys";
import {
  decryptDataKeyJson,
  decryptLegacyJson,
  decryptWithEphemeralKey,
  encryptDataKeyJson,
  encryptForPublicKey,
  encryptLegacyJson,
  importAesKey,
} from "./primitives";

describe("key tree vectors", () => {
  it("derives the key tree existing accounts were made with", async () => {
    const master = decodeHex(keyTree.masterSecretHex);
    expect(encodeHex(await deriveKey(master, "Happy EnCoder", ["content"]))).toBe(keyTree.contentSeedHex);
    expect(encodeHex(await deriveKey(master, "Happy Coder", ["analytics", "id"]))).toBe(keyTree.analyticsIdSeedHex);
  });
});

describe("go vectors", () => {
  const secret = decodeHex(vectors.masterSecretHex);

  it("derives the content keypair the Go side seals data keys to", async () => {
    expect(vectors.contentSeedHex).toBe(keyTree.contentSeedHex);
    const keys = await deriveAccountKeys(secret);
    expect(encodeHex(keys.content.publicKey)).toBe(vectors.contentPublicKeyHex);
  });

  it("decrypts Go legacy secretbox JSON", () => {
    expect(decryptLegacyJson(decodeBase64(vectors.legacyCiphertextB64), secret)).toEqual(vectors.payload);
  });

  it("decrypts Go AES-GCM data-key JSON", async () => {
    const key = await importAesKey(decodeHex(vectors.dataKeyHex));
    expect(await decryptDataKeyJson(decodeBase64(vectors.dataKeyCiphertextB64), key)).toEqual(vectors.payload);
  });

  it("opens a Go-wrapped data encryption key", async () => {
    const keys = await deriveAccountKeys(secret);
    expect(keys.nativeSecret).not.toBeNull();
    const wrapped = decodeBase64(vectors.wrappedDataKeyB64);
    expect(encodeHex(await openDataEncryptionKey(wrapped, keys))).toBe(vectors.dataKeyHex);
    // Browsers without WebCrypto X25519 take the tweetnacl path.
    expect(encodeHex(await openDataEncryptionKey(wrapped, { ...keys, nativeSecret: null }))).toBe(vectors.dataKeyHex);
    const tampered = wrapped.slice();
    tampered[tampered.length - 1]! ^= 1;
    await expect(openDataEncryptionKey(tampered, keys)).rejects.toThrow("failed to decrypt bundle");
  });

  it("matches Go unpadded base64url", () => {
    expect(encodeBase64Url(decodeHex(vectors.base64UrlSampleHex))).toBe(vectors.base64UrlSample);
    expect(encodeHex(decodeBase64Url(vectors.base64UrlSample))).toBe(vectors.base64UrlSampleHex);
  });
});

describe("account keypair", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is the same natively as with tweetnacl, for the vectors and random secrets", async () => {
    for (const secret of [decodeHex(vectors.masterSecretHex), ...Array.from({ length: 50 }, () => nacl.randomBytes(32))]) {
      const seed = await deriveKey(secret, "Happy EnCoder", ["content"]);
      const want = nacl.box.keyPair.fromSecretKey(nacl.hash(seed).slice(0, 32));
      const slow = vi.spyOn(nacl.box.keyPair, "fromSecretKey");
      const { content, nativeSecret } = await deriveAccountKeys(secret);
      expect(slow).not.toHaveBeenCalled();
      slow.mockRestore();
      expect(encodeHex(content.publicKey)).toBe(encodeHex(want.publicKey));
      expect(encodeHex(content.secretKey)).toBe(encodeHex(want.secretKey));
      expect(nativeSecret!.extractable).toBe(false);
    }
  });

  it.each([
    ["WebCrypto has no X25519", "importKey", () => Promise.reject(new DOMException("no", "NotSupportedError"))],
    ["deriving fails", "deriveBits", () => Promise.reject(new DOMException("no", "OperationError"))],
    ["the result has the wrong length", "deriveBits", () => Promise.resolve(new ArrayBuffer(16))],
  ] as const)("falls back to tweetnacl when %s", async (_, method, fail) => {
    const real = crypto.subtle[method].bind(crypto.subtle) as (...a: unknown[]) => Promise<unknown>;
    // Only X25519 fails: the key tree above it is HMAC.
    vi.spyOn(crypto.subtle, method).mockImplementation(((...a: unknown[]) => (a.some((x) => (x as { name?: string }).name === "X25519") ? fail() : real(...a))) as never);
    const { content } = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    expect(encodeHex(content.publicKey)).toBe(vectors.contentPublicKeyHex);
  });
});

describe("round trips", () => {
  it("legacy", () => {
    const key = nacl.randomBytes(32);
    expect(decryptLegacyJson(encryptLegacyJson({ a: 1 }, key), key)).toEqual({ a: 1 });
  });

  it("data key layout is 0x00 || nonce12 || ct||tag16", async () => {
    const key = await importAesKey(nacl.randomBytes(32));
    const ct = await encryptDataKeyJson({ hello: "world" }, key);
    expect(ct[0]).toBe(0);
    expect(ct.length).toBe(1 + 12 + JSON.stringify({ hello: "world" }).length + 16);
    expect(await decryptDataKeyJson(ct, key)).toEqual({ hello: "world" });
  });

  it("box bundle layout is pub32 || nonce24 || box", () => {
    const kp = nacl.box.keyPair();
    const msg = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const bundle = encryptForPublicKey(msg, kp.publicKey);
    expect(bundle.length).toBe(32 + 24 + 32 + 16);
    expect(decryptWithEphemeralKey(bundle, kp.secretKey)).toEqual(msg);
  });
});

describe("error cases (mirroring cryptoutil_test.go)", () => {
  it("rejects short legacy ciphertext", () => {
    expect(() => decryptLegacyJson(new Uint8Array(10), new Uint8Array(32))).toThrow("ciphertext too short");
  });
  it("rejects legacy ciphertext under the wrong key", () => {
    const ct = encryptLegacyJson({ a: 1 }, nacl.randomBytes(32));
    expect(() => decryptLegacyJson(ct, nacl.randomBytes(32))).toThrow("decrypt failed");
  });
  it("rejects unknown data-key version", async () => {
    const key = await importAesKey(nacl.randomBytes(32));
    await expect(decryptDataKeyJson(new Uint8Array([1, 2, 3]), key)).rejects.toThrow("unsupported");
  });
  it("rejects invalid AES key length", async () => {
    await expect(importAesKey(new Uint8Array(16))).rejects.toThrow("invalid data key length");
  });
  it("rejects short box bundles and bad public keys", () => {
    expect(() => decryptWithEphemeralKey(new Uint8Array(40), new Uint8Array(32))).toThrow("invalid bundle length");
    expect(() => encryptForPublicKey(new Uint8Array(1), new Uint8Array(16))).toThrow("invalid public key length");
  });
  it("base64 round trips arbitrary bytes", () => {
    const b = nacl.randomBytes(1000);
    expect(decodeBase64(encodeBase64(b))).toEqual(b);
  });
});

describe("createCipher", () => {
  it("never runs tweetnacl's X25519 on the main thread when WebCrypto has it", async () => {
    const { createCipher } = await import("./cipher");
    const keys = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    const slow = vi.spyOn(nacl.box, "open");
    try {
      expect((await createCipher(keys, vectors.wrappedDataKeyB64)).variant).toBe("dataKey");
      expect(slow).not.toHaveBeenCalled();
    } finally {
      slow.mockRestore();
    }
  });

  it("reopens a resealed data key without X25519, and ignores one it cannot read", async () => {
    const { createCipher } = await import("./cipher");
    const keys = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    const first = await createCipher(keys, vectors.wrappedDataKeyB64);
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    try {
      const again = await createCipher(keys, vectors.wrappedDataKeyB64, first.resealed);
      expect(derive).not.toHaveBeenCalled();
      expect(await again.decrypt(vectors.dataKeyCiphertextB64)).toEqual(vectors.payload);
      const bad = await createCipher(keys, vectors.wrappedDataKeyB64, new Uint8Array(72));
      expect(derive).toHaveBeenCalledTimes(1);
      expect(await bad.decrypt(vectors.dataKeyCiphertextB64)).toEqual(vectors.payload);
    } finally {
      derive.mockRestore();
    }
  });

  it("uses the data key when the row carries one, legacy otherwise", async () => {
    const { createCipher } = await import("./cipher");
    const keys = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    const dk = await createCipher(keys, vectors.wrappedDataKeyB64);
    expect(dk.variant).toBe("dataKey");
    expect(await dk.decrypt(vectors.dataKeyCiphertextB64)).toEqual(vectors.payload);
    expect(await dk.decrypt(await dk.encrypt({ x: 1 }))).toEqual({ x: 1 });
    const legacy = await createCipher(keys, null);
    expect(legacy.variant).toBe("legacy");
    expect(await legacy.decrypt(vectors.legacyCiphertextB64)).toEqual(vectors.payload);
  });

  it("opens Go-compressed payloads with both variants", async () => {
    const { createCipher } = await import("./cipher");
    const keys = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    expect(await (await createCipher(keys, vectors.wrappedDataKeyB64)).decrypt(vectors.compressedDataKeyCiphertextB64)).toEqual(vectors.longPayload);
    expect(await (await createCipher(keys, null)).decrypt(vectors.compressedLegacyCiphertextB64)).toEqual(vectors.longPayload);
  });

  it("compresses only when asked and only when it helps", async () => {
    const { createCipher } = await import("./cipher");
    const keys = await deriveAccountKeys(decodeHex(vectors.masterSecretHex));
    const text = { text: "the same words ".repeat(200) };
    const noise = { text: encodeBase64(nacl.randomBytes(300)) + encodeHex(new Uint8Array(1)) };
    for (const dek of [vectors.wrappedDataKeyB64, null]) {
      const c = await createCipher(keys, dek);
      const plain = await c.encrypt(text);
      const small = await c.encrypt(text, true);
      expect(small.length * 5).toBeLessThan(plain.length);
      expect(await c.decrypt(small)).toEqual(text);
      for (const v of [{ a: 1 }, noise]) expect(await c.decrypt(await c.encrypt(v, true))).toEqual(v);
      const image = nacl.randomBytes(5000);
      expect(await c.openBytes(await c.sealBytes(image))).toEqual(image);
    }
  });
});

describe("compressed plaintext", () => {
  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

  it("leaves short and incompressible plaintexts alone", async () => {
    for (const p of [json("x".repeat(500)), nacl.randomBytes(4000)]) expect(await compress(p)).toBe(p);
    expect((await compress(json("x".repeat(510))))[0]).toBe(COMPRESSED);
  });

  it("rejects truncated input and stops at the size limit", async () => {
    const packed = (await compress(json("x".repeat(100_000)))).subarray(1);
    expect((await inflate(packed, 100_002)).length).toBe(100_002);
    await expect(inflate(packed, 100_001)).rejects.toThrow("too large");
    await expect(inflate(packed.subarray(0, packed.length - 3), 200_000)).rejects.toThrow();
  });
  // Trailing data: Node 22 lets it pass, browsers must not. e2e/blobs.spec.ts checks that.
});
