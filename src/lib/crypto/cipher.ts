// Per-session / per-machine cipher. A row with a wrapped dataEncryptionKey
// uses AES-256-GCM (EncryptionDataKey); without one, or when it does not
// unwrap, the account secret is the secretbox key (EncryptionLegacy). This
// mirrors happy_flutter's encryption_manager.dart fallback.
import { markDecrypted, type Decrypted } from "../decrypted";
import { decodeBase64, encodeBase64 } from "./base64";
import { openDataEncryptionKey, type AccountKeys } from "./keys";
import {
  decryptDataKeyJson,
  decryptLegacyBytes,
  decryptLegacyJson,
  encryptDataKeyJson,
  encryptLegacyBytes,
  encryptLegacyJson,
  importAesKey,
} from "./primitives";

export interface Cipher {
  readonly variant: "legacy" | "dataKey";
  /** The data key resealed under the master secret (secretbox). Opening it
   * skips the X25519 of the server's wrap, by far the dearest step of opening
   * a row, so the list cache keeps it next to the row. */
  readonly resealed?: Uint8Array;
  decrypt(b64: string): Promise<Decrypted<unknown>>;
  encrypt(value: unknown): Promise<string>;
}

/** `resealed` is a hint from an earlier cipher for the same `wrappedDek`; an unreadable one is ignored. */
export async function createCipher(keys: AccountKeys, wrappedDek: string | null | undefined, resealed?: Uint8Array): Promise<Cipher> {
  if (wrappedDek) {
    try {
      const known = resealed && openResealed(resealed, keys.secret);
      const dek = known ?? (await openDataEncryptionKey(decodeBase64(wrappedDek), keys));
      const aes = await importAesKey(dek);
      return {
        variant: "dataKey",
        resealed: known ? resealed! : encryptLegacyBytes(dek, keys.secret),
        decrypt: async (b64) => markDecrypted(await decryptDataKeyJson(decodeBase64(b64), aes)),
        encrypt: async (v) => encodeBase64(await encryptDataKeyJson(v, aes)),
      };
    } catch {
      /* Flutter falls back to legacy when the key does not unwrap. */
    }
  }
  const secret = keys.secret;
  return {
    variant: "legacy",
    decrypt: async (b64) => markDecrypted(decryptLegacyJson(decodeBase64(b64), secret)),
    encrypt: async (v) => encodeBase64(encryptLegacyJson(v, secret)),
  };
}

function openResealed(sealed: Uint8Array, secret: Uint8Array): Uint8Array | undefined {
  try {
    return decryptLegacyBytes(sealed, secret);
  } catch {
    return undefined;
  }
}
