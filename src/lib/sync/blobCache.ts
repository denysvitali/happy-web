// Image blobs on disk, as the server's ciphertext (never decrypted). A
// database of its own, so adding it changed nothing for tabs still running an
// older build; "Forget this device" deletes it with the credentials.
import { BLOB_DB, loadCredentials } from "../auth/storage";

const MAX_BYTES = 100 * 1024 * 1024;
const DATA = "data";
/** id → size and last use, so eviction never loads the blobs themselves. */
const USE = "use";
interface Use {
  size: number;
  at: number;
}

async function tx<T>(run: (data: IDBObjectStore, use: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(BLOB_DB, 1);
    req.onupgradeneeded = () => [DATA, USE].forEach((s) => req.result.createObjectStore(s));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("indexedDB open failed"));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction([DATA, USE], "readwrite");
      const req = run(t.objectStore(DATA), t.objectStore(USE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => reject(t.error ?? new Error("indexedDB transaction failed"));
    });
  } finally {
    db.close();
  }
}

/** Best effort: a browser without storage only re-downloads. */
export async function cachedBlob(id: string): Promise<Uint8Array | undefined> {
  try {
    const found = await tx<unknown>((data, use) => {
      const req = data.get(id) as IDBRequest<unknown>;
      req.onsuccess = () => {
        if (req.result instanceof Uint8Array) use.put({ size: req.result.length, at: Date.now() } satisfies Use, id);
      };
      return req;
    });
    return found instanceof Uint8Array ? found : undefined;
  } catch {
    return undefined;
  }
}

/** Stores a blob, then drops the least recently used ones past `max` bytes. */
export async function cacheBlob(id: string, bytes: Uint8Array, max = MAX_BYTES): Promise<void> {
  try {
    // A download that outlived "Forget this device" must not bring it back.
    if (!(await loadCredentials())) return;
    await tx((data, use) => {
      data.put(bytes, id);
      use.put({ size: bytes.length, at: Date.now() } satisfies Use, id);
      const uses = use.getAll() as IDBRequest<Use[]>;
      const ids = use.getAllKeys();
      ids.onsuccess = () => {
        const all = uses.result.map((u, i) => ({ ...u, id: ids.result[i]! })).sort((a, b) => a.at - b.at);
        let total = all.reduce((n, u) => n + u.size, 0);
        for (const u of all) {
          if (total <= max) break;
          if (u.id === id) continue;
          data.delete(u.id);
          use.delete(u.id);
          total -= u.size;
        }
      };
      return ids;
    });
  } catch {
    /* full or unavailable */
  }
}
