// Images stored apart from their messages: the server holds ciphertext named
// by its hash (blobRef.ts has the message side). Loaded on first use.
import { HttpError, TimeoutError } from "../api/http";
import type { ApiClient } from "../api/client";
import { decodeBase64, encodeBase64, encodeHex } from "../crypto/base64";
import type { Cipher } from "../crypto/cipher";
import { cacheBlob, cachedBlob } from "./blobCache";
import { blobUri, type BlobRef } from "./blobRef";
import type { ImageData } from "./imageNotes";

/** Downloads at once, across all chats: images must not starve messages. */
const PARALLEL = 3;
/** Images with less base64 than this stay in the message. */
const MIN_BLOB_BASE64 = 8 * 1024;

const hashOf = async (bytes: Uint8Array) => encodeHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));

let running = 0;
const waiting = new Set<() => void>();

async function slot<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (running >= PARALLEL) {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        waiting.delete(start);
        signal?.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        waiting.delete(start);
        reject(signal!.reason as Error);
      };
      if (signal?.aborted) return stop();
      waiting.add(start);
      signal?.addEventListener("abort", stop, { once: true });
    });
  } else running++;
  // From here this call owns a place, its own or one handed over.
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    const next = waiting.values().next().value;
    if (next) next();
    else running--;
  }
}

/** The image as a `data:` URL, from disk or the server. */
export async function loadBlob(api: ApiClient, cipher: Cipher, sessionId: string, ref: BlobRef, signal?: AbortSignal): Promise<string> {
  let sealed = await cachedBlob(ref.id);
  if (!sealed) {
    sealed = await slot(signal, () => api.getBlob(sessionId, ref.id, signal));
    if ((await hashOf(sealed)) !== ref.id) throw new Error("The image does not match its reference");
    void cacheBlob(ref.id, sealed);
  }
  return `data:${ref.mime};base64,${encodeBase64(await cipher.openBytes(sealed))}`;
}

/** The message can arrive before its blob, and links drop: worth asking again. */
export const retryBlob = (e: unknown): boolean =>
  e instanceof TimeoutError || e instanceof TypeError || (e instanceof HttpError && (e.status === 404 || e.status === 429 || e.status >= 500));

interface Sealed {
  sessionId: string;
  id: string;
  bytes: Uint8Array;
  /** Of the image itself, for the URI. */
  size: number;
  stored: boolean;
}
/** By image object, which a failed message keeps for its retry: the same bytes go up again. */
const sealedImages = new WeakMap<ImageData, Sealed>();

/** Uploads a message's images one by one. Returns the URI per image; undefined
 * leaves that one inline (small, or the upload failed). */
export async function uploadImages(api: ApiClient, cipher: Cipher, sessionId: string, images: readonly ImageData[]): Promise<(string | undefined)[]> {
  const out: (string | undefined)[] = [];
  let failed = false;
  for (const image of images) {
    if (failed || image.data.length < MIN_BLOB_BASE64) {
      out.push(undefined);
      continue;
    }
    try {
      let s = sealedImages.get(image);
      if (s?.sessionId !== sessionId) {
        const plain = decodeBase64(image.data);
        const bytes = await cipher.sealBytes(plain);
        s = { sessionId, id: await hashOf(bytes), bytes, size: plain.length, stored: false };
        sealedImages.set(image, s);
      }
      if (!s.stored) {
        await api.putBlob(sessionId, s.id, s.bytes);
        s.stored = true;
        // This browser shows the sent row without downloading its own image.
        await cacheBlob(s.id, s.bytes);
      }
      const { mime, width, height } = image;
      out.push(blobUri({ id: s.id, mime, ...(width && height && { width, height }) }, s.size));
    } catch {
      failed = true; // the rest would most likely fail the same way
      out.push(undefined);
    }
  }
  return out;
}
