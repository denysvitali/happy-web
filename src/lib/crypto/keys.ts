// Account key material derived from the 32-byte master secret, matching
// happy_flutter's DeriveKey (lib/core/encryption/derive_key.dart) and
// libsodium crypto_box_seed_keypair. Daemons seal data keys to the public key
// the app hands them, so Flutter is the authority here. Note:
// happy-cli-go's flutter_compat_test.go helper swaps the root HMAC arguments.
import nacl from "tweetnacl";
import { concatBytes } from "./base64";
import { decryptWithEphemeralKey, importBoxSecret, openEphemeralBox } from "./primitives";

const enc = new TextEncoder();

async function hmacSha512(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data as BufferSource));
}

/**
 * deriveKey(master, usage, path): HMAC-SHA512 key tree.
 *   root  = HMAC(key=utf8(usage + " Master Seed"), data=master) → key[0:32], chain[32:64]
 *   child = HMAC(key=chain,  data=0x00 || utf8(segment))  → key[0:32], chain[32:64]
 */
export async function deriveKey(master: Uint8Array, usage: string, path: string[]): Promise<Uint8Array> {
  let i = await hmacSha512(enc.encode(`${usage} Master Seed`), master);
  for (const segment of path) {
    i = await hmacSha512(i.subarray(32, 64), concatBytes(new Uint8Array([0]), enc.encode(segment)));
  }
  return i.slice(0, 32);
}

/** X25519's base point: a private key's public half is their shared secret. */
const BASE_POINT = new Uint8Array(32);
BASE_POINT[0] = 9;

/** The public half of `secret`, off the main thread; null when WebCrypto cannot
 * say. Bits derived from a non-extractable key, so nothing is ever exported. */
async function nativePublicKey(secret: CryptoKey): Promise<Uint8Array | null> {
  try {
    const base = await crypto.subtle.importKey("raw", BASE_POINT, { name: "X25519" }, false, []);
    const pub = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: base }, secret, 256));
    return pub.length === nacl.box.publicKeyLength ? pub : null;
  } catch {
    return null;
  }
}

export interface AccountKeys {
  /** Master secret; also the legacy secretbox key for pre-data-key rows. */
  readonly secret: Uint8Array;
  /** X25519 keypair that per-session/machine data keys are sealed to. */
  readonly content: nacl.BoxKeyPair;
  /** `content.secretKey` as a WebCrypto key; null in browsers without X25519. */
  readonly nativeSecret: CryptoKey | null;
}

/** The content keypair is libsodium's crypto_box_seed_keypair: sk = SHA-512(seed)[0:32].
 * Every start waits for it, and tweetnacl's X25519 is slow and runs on the main
 * thread, so WebCrypto computes the public half where it can. */
export async function deriveAccountKeys(secret: Uint8Array): Promise<AccountKeys> {
  if (secret.length !== 32) throw new Error("master secret must be 32 bytes");
  const seed = await deriveKey(secret, "Happy EnCoder", ["content"]);
  const secretKey = nacl.hash(seed).slice(0, 32);
  const nativeSecret = await importBoxSecret(secretKey);
  const publicKey = nativeSecret && (await nativePublicKey(nativeSecret));
  return { secret, content: publicKey ? { publicKey, secretKey } : nacl.box.keyPair.fromSecretKey(secretKey), nativeSecret };
}

/**
 * Opens a wrapped data encryption key: 0x00 || ephemeralPub || nonce || box(key).
 * Every listed row needs one, so it runs on native X25519 where there is any:
 * tweetnacl's takes ~1 ms of main thread per key.
 */
export async function openDataEncryptionKey(wrapped: Uint8Array, keys: AccountKeys): Promise<Uint8Array> {
  if (wrapped.length < 1 || wrapped[0] !== 0) throw new Error("unsupported data encryption key version");
  const bundle = wrapped.subarray(1);
  return keys.nativeSecret ? openEphemeralBox(bundle, keys.nativeSecret) : decryptWithEphemeralKey(bundle, keys.content.secretKey);
}
