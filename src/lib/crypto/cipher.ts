// Per-session / per-machine cipher. A row with a wrapped dataEncryptionKey
// uses AES-256-GCM (EncryptionDataKey); without one, or when it does not
// unwrap, the account secret is the secretbox key (EncryptionLegacy). This
// mirrors happy_flutter's encryption_manager.dart fallback.
import { markDecrypted, type Decrypted } from "../decrypted";
import { decodeBase64, encodeBase64 } from "./base64";
import { compress } from "./compress";
import { openDataEncryptionKey, type AccountKeys } from "./keys";
import {
  decryptDataKeyBytes,
  decryptDataKeyJson,
  decryptLegacyBytes,
  encryptDataKeyBytes,
  encryptLegacyBytes,
  importAesKey,
  jsonBytes,
  parsePlain,
} from "./primitives";

export interface Cipher {
  readonly variant: "legacy" | "dataKey";
  /** The data key resealed under the master secret (secretbox). Opening it
   * skips the X25519 of the server's wrap, by far the dearest step of opening
   * a row, so the list cache keeps it next to the row. */
  readonly resealed?: Uint8Array;
  decrypt(b64: string): Promise<Decrypted<unknown>>;
  /** `compact`: compress first; only for a reader that takes it (metadata `wire`). */
  encrypt(value: unknown, compact?: boolean): Promise<string>;
  /** Raw bytes in the same envelope (image blobs), never compressed. */
  openBytes(sealed: Uint8Array): Promise<Uint8Array>;
  sealBytes(plain: Uint8Array): Promise<Uint8Array>;
}

const plaintext = async (value: unknown, compact: boolean | undefined) => (compact ? compress(jsonBytes(value)) : jsonBytes(value));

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
        encrypt: async (v, compact) => encodeBase64(await encryptDataKeyBytes(await plaintext(v, compact), aes)),
        openBytes: (b) => decryptDataKeyBytes(b, aes),
        sealBytes: (b) => encryptDataKeyBytes(b, aes),
      };
    } catch {
      /* Flutter falls back to legacy when the key does not unwrap. */
    }
  }
  const secret = keys.secret;
  return {
    variant: "legacy",
    decrypt: async (b64) => markDecrypted(await parsePlain(decryptLegacyBytes(decodeBase64(b64), secret))),
    encrypt: async (v, compact) => encodeBase64(encryptLegacyBytes(await plaintext(v, compact), secret)),
    openBytes: async (b) => decryptLegacyBytes(b, secret),
    sealBytes: async (b) => encryptLegacyBytes(b, secret),
  };
}

function openResealed(sealed: Uint8Array, secret: Uint8Array): Uint8Array | undefined {
  try {
    return decryptLegacyBytes(sealed, secret);
  } catch {
    return undefined;
  }
}
