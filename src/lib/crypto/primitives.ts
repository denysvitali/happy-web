// Wire-level primitives mirroring happy-cli-go internal/api/cryptoutil.
//
// - Legacy:   nonce(24) || secretbox(json)                (NaCl secretbox)
// - Data key: 0x00 || nonce(12) || AES-256-GCM(json)||tag  (WebCrypto)
// - Plaintext may be compressed (compress.ts).
// - Box:      ephemeralPub(32) || nonce(24) || box(msg)   (NaCl box)
import nacl from "tweetnacl";
import { concatBytes } from "./base64";
import { COMPRESSED, inflate } from "./compress";

/** Matches cryptoutil.maxDecodedJSONBytes: refuse to parse huge plaintexts. */
export const MAX_DECODED_JSON_BYTES = 4 * 1024 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

function parseBoundedJson(plain: Uint8Array): unknown {
  if (plain.length > MAX_DECODED_JSON_BYTES) {
    throw new Error(`decrypted payload too large: ${plain.length} bytes`);
  }
  return JSON.parse(dec.decode(plain));
}

/** Decodes a message plaintext: JSON, or compressed JSON (compress.ts). */
export async function parsePlain(plain: Uint8Array): Promise<unknown> {
  return parseBoundedJson(plain[0] === COMPRESSED ? await inflate(plain.subarray(1), MAX_DECODED_JSON_BYTES) : plain);
}

export const jsonBytes = (value: unknown): Uint8Array => enc.encode(JSON.stringify(value));

// ---- Legacy (NaCl secretbox) ------------------------------------------------

export function encryptLegacyBytes(plain: Uint8Array, key: Uint8Array): Uint8Array {
  const nonce = randomBytes(nacl.secretbox.nonceLength);
  return concatBytes(nonce, nacl.secretbox(plain, nonce, key));
}

export function decryptLegacyBytes(data: Uint8Array, key: Uint8Array): Uint8Array {
  if (data.length < 24) throw new Error("ciphertext too short");
  const out = nacl.secretbox.open(data.subarray(24), data.subarray(0, 24), key);
  if (!out) throw new Error("decrypt failed");
  return out;
}

export function encryptLegacyJson(value: unknown, key: Uint8Array): Uint8Array {
  return encryptLegacyBytes(jsonBytes(value), key);
}

/** For the account's own documents, which are never compressed; so it stays synchronous. */
export function decryptLegacyJson(data: Uint8Array, key: Uint8Array): unknown {
  return parseBoundedJson(decryptLegacyBytes(data, key));
}

// ---- Data key (AES-256-GCM) -------------------------------------------------

const GCM_NONCE = 12;

/** Imports a raw 32-byte AES key as a non-extractable WebCrypto key. */
export async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error(`invalid data key length: ${raw.length}`);
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function encryptDataKeyJson(value: unknown, key: CryptoKey): Promise<Uint8Array> {
  return encryptDataKeyBytes(jsonBytes(value), key);
}

export async function encryptDataKeyBytes(plain: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const nonce = randomBytes(GCM_NONCE);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, plain as BufferSource),
  );
  return concatBytes(new Uint8Array([0]), nonce, sealed);
}

export async function decryptDataKeyJson(data: Uint8Array, key: CryptoKey): Promise<unknown> {
  return parsePlain(await decryptDataKeyBytes(data, key));
}

export async function decryptDataKeyBytes(data: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  if (data.length < 1 || data[0] !== 0) throw new Error("unsupported data-key payload version");
  if (data.length < 1 + GCM_NONCE) throw new Error("ciphertext too short");
  const nonce = data.subarray(1, 1 + GCM_NONCE);
  const body = data.subarray(1 + GCM_NONCE);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, body as BufferSource));
}

// ---- Ephemeral NaCl box -----------------------------------------------------

export function encryptForPublicKey(message: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
  if (recipientPublicKey.length !== 32) {
    throw new Error(`invalid public key length: expected 32, got ${recipientPublicKey.length}`);
  }
  const eph = nacl.box.keyPair();
  const nonce = randomBytes(nacl.box.nonceLength);
  return concatBytes(eph.publicKey, nonce, nacl.box(message, nonce, recipientPublicKey, eph.secretKey));
}

export function decryptWithEphemeralKey(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array {
  if (bundle.length < 32 + 24) throw new Error("invalid bundle length");
  const out = nacl.box.open(bundle.subarray(56), bundle.subarray(32, 56), bundle.subarray(0, 32), recipientSecretKey);
  if (!out) throw new Error("failed to decrypt bundle");
  return out;
}

/** PKCS#8 header of a raw X25519 private key (RFC 8410). */
const X25519_PKCS8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
/** NaCl's box_beforenm: HSalsa20 of the raw shared secret under a zero nonce. */
const SIGMA = enc.encode("expand 32-byte k");
const { crypto_core_hsalsa20: hsalsa20 } = (nacl as unknown as { lowlevel: { crypto_core_hsalsa20(out: Uint8Array, nonce: Uint8Array, key: Uint8Array, sigma: Uint8Array): number } }).lowlevel;

/** Non-extractable; null where WebCrypto has no X25519 (Chrome < 133, Safari < 17, Firefox < 130). */
export async function importBoxSecret(secretKey: Uint8Array): Promise<CryptoKey | null> {
  try {
    return await crypto.subtle.importKey("pkcs8", concatBytes(X25519_PKCS8, secretKey) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
  } catch {
    return null;
  }
}

/** decryptWithEphemeralKey with the X25519 step done natively, off the main thread. */
export async function openEphemeralBox(bundle: Uint8Array, secret: CryptoKey): Promise<Uint8Array> {
  if (bundle.length < 32 + 24) throw new Error("invalid bundle length");
  const eph = await crypto.subtle.importKey("raw", bundle.subarray(0, 32) as BufferSource, { name: "X25519" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: eph }, secret, 256));
  const key = new Uint8Array(32);
  hsalsa20(key, new Uint8Array(16), shared, SIGMA);
  const out = nacl.box.open.after(bundle.subarray(56), bundle.subarray(32, 56), key);
  if (!out) throw new Error("failed to decrypt bundle");
  return out;
}
