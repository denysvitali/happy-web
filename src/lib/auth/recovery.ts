// The account's recovery key: the 32-byte master secret as base32 in groups of
// five, the format Happy clients have always used for it. Whoever holds it has
// the whole account; without it and without a linked device nobody can read the
// account's data again.
//
// The account itself is an Ed25519 key seeded with the same secret, so the key
// alone signs in (POST /v1/auth).
import nacl from "tweetnacl";
import { HttpError } from "../api/http";
import { decodeBase64Url, encodeBase64 } from "../crypto/base64";
import { markDecrypted } from "../decrypted";
import type { LinkResult } from "./link";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** 32 bytes in base32, unpadded. */
const LENGTH = 52;

export function formatRecoveryKey(secret: Uint8Array): string {
  let out = "";
  let bits = 0;
  let n = 0;
  for (const b of secret) {
    bits = (bits << 8) | b;
    for (n += 8; n >= 5; n -= 5) out += ALPHABET[(bits >>> (n - 5)) & 31]!;
    bits &= 31;
  }
  if (n) out += ALPHABET[(bits << (5 - n)) & 31]!;
  return out.match(/.{1,5}/g)!.join("-");
}

/** The secret behind a typed or pasted key, or null when it cannot be one.
 * Digits base32 lacks are read as the letters they look like. */
export function parseRecoveryKey(text: string): Uint8Array<ArrayBuffer> | null {
  const s = text
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0/g, "O")
    .replace(/1/g, "I")
    .replace(/8/g, "B")
    .replace(/9/g, "G");
  if (s.length !== LENGTH) return null;
  const out = new Uint8Array(32);
  let bits = 0;
  let n = 0;
  let i = 0;
  for (const c of s) {
    bits = ((bits << 5) | ALPHABET.indexOf(c)) & 0xfff;
    n += 5;
    if (n >= 8) {
      n -= 8;
      out[i++] = bits >>> n;
    }
  }
  // Four bits are left over; a real key has them zero.
  return bits & 0xf ? null : out;
}

export class UnknownKeyError extends Error {
  constructor() {
    super("No account on this server uses this key.");
    this.name = "UnknownKeyError";
  }
}

/** Signs in with the master secret. `mustExist`: the server would otherwise
 * open a new, empty account for a mistyped key. */
async function signIn(serverUrl: string, secret: Uint8Array, signal?: AbortSignal): Promise<string> {
  const pair = nacl.sign.keyPair.fromSeed(secret);
  const challenge = nacl.randomBytes(32);
  // Lazy: keeps protobuf-es out of the initial bundle.
  const [{ callGateway }, { AuthService }] = await Promise.all([import("../api/gateway"), import("@/gen/auth_pb")]);
  try {
    const res = await callGateway(
      serverUrl,
      AuthService.method.login,
      { publicKey: encodeBase64(pair.publicKey), challenge: encodeBase64(challenge), signature: encodeBase64(nacl.sign.detached(challenge, pair.secretKey)), mustExist: true },
      { signal },
    );
    if (!res.token) throw new Error("The server sent no token.");
    return res.token;
  } catch (e) {
    throw e instanceof HttpError && e.status === 404 ? new UnknownKeyError() : e;
  } finally {
    pair.secretKey.fill(0);
  }
}

/** Links this browser with a recovery key instead of another device. */
export async function restoreAccount(serverUrl: string, secret: Uint8Array): Promise<LinkResult> {
  return { token: await signIn(serverUrl, secret), secret: markDecrypted(secret) };
}

/** The account a token was issued to; undefined when it does not say. */
function accountOf(token: string): string | undefined {
  try {
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(token.split(".")[1]!))) as { user?: unknown; sub?: unknown };
    const id = claims.user ?? claims.sub;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether signing in with `secret` really opens the account `token` belongs
 * to, so nobody keeps a key that would not bring them back. */
export async function opensAccount(serverUrl: string, secret: Uint8Array, token: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const found = accountOf(await signIn(serverUrl, secret, signal));
    return found !== undefined && found === accountOf(token);
  } catch (e) {
    if (e instanceof UnknownKeyError) return false;
    throw e;
  }
}
