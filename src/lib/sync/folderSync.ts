// Keeps the account's session-folder document in sync: one KV entry, end-to-
// end encrypted with a folder key wrapped per reader (account, legacy, each
// data-key machine). Edits apply optimistically and are written with a
// version check; a lost race re-applies the edit to the newer document.
// Wire format: happy-cli-go docs/operations/session-folders.md.
//
// The entry's ciphertext is also kept in IndexedDB, so that a reload lists the
// folders before the server answers. That copy is for looking only: edits
// always start from a document the server sent.
import type { ApiClient } from "../api/client";
import { tx } from "../auth/storage";
import { concatBytes, decodeBase64, encodeBase64 } from "../crypto/base64";
import type { Cipher } from "../crypto/cipher";
import { openDataEncryptionKey, type AccountKeys } from "../crypto/keys";
import {
  decryptDataKeyJson,
  decryptLegacyJson,
  encryptDataKeyJson,
  encryptForPublicKey,
  encryptLegacyJson,
  importAesKey,
  randomBytes,
} from "../crypto/primitives";
import { markDecrypted } from "../decrypted";
import { cloneDoc, emptyDoc, FOLDERS_KV_KEY, FOLDERS_VERSION, parseDoc, type FolderDoc } from "./folders";
import { Store } from "./store";

export type FolderStatus = "loading" | "ready" | "readonly" | "unreadable" | "error";

export interface FolderState {
  status: FolderStatus;
  doc: FolderDoc;
}

interface Envelope {
  v: number;
  keys: { account?: string; legacy?: string; machines?: Record<string, string> };
  data: string;
}

interface Opened {
  doc: FolderDoc;
  env: Envelope | null;
  fk: Uint8Array | null;
  version: number;
}

const MAX_ATTEMPTS = 5;
/** Key in the "cache" store ("Forget this device" deletes it with the database). */
const CACHE_KEY = "folders";

interface Cached {
  /** Server and account it belongs to; anyone else ignores it. */
  owner: string;
  value: string;
  version: number;
}
const enc = new TextEncoder();
const dec = new TextDecoder();

export class FolderReadOnlyError extends Error {
  override name = "FolderReadOnlyError";
}

class FolderUnreadableError extends Error {
  override name = "FolderUnreadableError";
}

const statusFor = (err: unknown): FolderStatus =>
  err instanceof FolderReadOnlyError ? "readonly" : err instanceof FolderUnreadableError ? "unreadable" : "error";

type Op = (d: FolderDoc) => void;

export class FolderSync {
  readonly state = new Store<FolderState>({ status: "loading", doc: emptyDoc() });
  private confirmed: Opened = { doc: emptyDoc(), env: null, fk: null, version: -1 };
  private pending: Op[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  /** False until the server's document is in `confirmed`. */
  private answered = false;
  /** The cached document, shown until then. */
  private cached: FolderDoc | undefined;
  private readonly owner: string;
  private caching = true;
  private peeked: Promise<void> | undefined;

  constructor(
    private readonly api: ApiClient,
    private readonly keys: AccountKeys,
    /** Data-key ciphers of the machines this account knows, by machine id. */
    private readonly machineCiphers: () => ReadonlyMap<string, Cipher>,
  ) {
    this.owner = `${api.baseUrl}|${encodeBase64(keys.content.publicKey)}`;
  }

  async load(): Promise<void> {
    const cached = this.peek();
    try {
      this.setConfirmed(await this.fetch());
      void this.ensureWraps();
    } catch (err) {
      await cached;
      this.failed(err);
    }
  }

  /** Shows the cached document until the server answers; settles when it is up (or there is none). */
  peek(): Promise<void> {
    return (this.peeked ??= this.answered ? Promise.resolve() : this.showCached());
  }

  /** Writes no more to the cache (this device is being forgotten). */
  stopCaching(): void {
    this.caching = false;
  }

  /** A `kv-batch-update` for our key: adopt newer versions. */
  async onKvChange(value: string | null | undefined, version: number): Promise<void> {
    if (version <= this.confirmed.version) return;
    try {
      this.setConfirmed(value ? await this.open(value, version) : { doc: emptyDoc(), env: null, fk: null, version });
      this.remember(value ?? null, version);
    } catch (err) {
      this.failed(err);
    }
  }

  /**
   * Applies `op` now and writes it in the background. Validation errors are
   * thrown at once; a failed write rolls back and rejects.
   */
  update(op: Op): Promise<void> {
    const s = this.state.get().status;
    if (s === "readonly" || s === "unreadable") return Promise.reject(new FolderReadOnlyError("Folders can't be changed right now"));
    op(cloneDoc(this.state.get().doc)); // throws FolderError synchronously
    this.pending.push(op);
    this.publish();
    const run = this.chain.then(() => this.write(op));
    this.chain = run.catch(() => undefined);
    return run.finally(() => {
      this.pending = this.pending.filter((o) => o !== op);
      this.publish();
    });
  }

  /** Adds wraps for machines that have none yet (no visible change). */
  async ensureWraps(): Promise<void> {
    const c = this.confirmed;
    if (!c.env || this.state.get().status !== "ready") return;
    const have = c.env.keys.machines ?? {};
    const missing = [...this.machineCiphers().keys()].some((id) => !have[id]) || !c.env.keys.account || !c.env.keys.legacy;
    if (missing) await this.update(() => undefined).catch(() => undefined);
  }

  // ---- internals --------------------------------------------------------------

  private failed(err: unknown): void {
    const status = statusFor(err);
    // Unreachable: what is known still helps. Unreadable: the cached copy is outdated.
    if (status === "error") return this.state.set({ status, doc: this.known() });
    this.remember(null, 0);
    this.state.set({ status, doc: this.confirmed.doc });
  }

  /** The newest document there is to show. */
  private known(): FolderDoc {
    return this.answered ? this.confirmed.doc : (this.cached ?? this.confirmed.doc);
  }

  private async showCached(): Promise<void> {
    try {
      const c = (await tx("cache", "readonly", (s) => s.get(CACHE_KEY))) as Cached | undefined;
      if (c?.owner !== this.owner) return;
      const { doc } = await this.open(c.value, c.version);
      if (this.answered) return;
      this.cached = doc;
      if (this.state.get().status === "loading") this.state.set({ status: "loading", doc });
    } catch {
      // No cache, or one this version cannot read: the server's copy is on its way.
    }
  }

  /** Keeps the entry as the server has it, unless a newer one got there first; null drops it. */
  private remember(value: string | null, version: number): void {
    if (!this.caching) return;
    const { owner } = this;
    void tx("cache", "readwrite", (s) => {
      const req = s.get(CACHE_KEY);
      req.onsuccess = () => {
        const cur = req.result as Cached | undefined;
        if (value === null) s.delete(CACHE_KEY);
        else if (cur?.owner !== owner || cur.version <= version) s.put({ owner, value, version } satisfies Cached, CACHE_KEY);
      };
      return req;
    }).catch(() => undefined);
  }

  private publish(): void {
    let doc = this.known();
    if (this.pending.length) {
      doc = cloneDoc(doc);
      for (const op of this.pending) {
        try {
          op(doc);
        } catch {
          /* no longer applies to the newer document */
        }
      }
    }
    this.state.set({ status: this.answered ? "ready" : this.state.get().status, doc });
  }

  private setConfirmed(o: Opened): void {
    this.answered = true;
    this.confirmed = o;
    this.publish();
  }

  private async fetch(): Promise<Opened> {
    const e = await this.api.getKv(FOLDERS_KV_KEY);
    const o = e ? await this.open(e.value, e.version) : { doc: emptyDoc(), env: null, fk: null, version: -1 };
    this.remember(e?.value ?? null, o.version);
    return o;
  }

  private async write(op: Op): Promise<void> {
    if (!this.answered) this.setConfirmed(await this.fetch());
    let cur = this.confirmed;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const next = cloneDoc(cur.doc);
      op(next);
      const { value, env, fk } = await this.seal(next, cur);
      const res = await this.api.putKv(FOLDERS_KV_KEY, value, cur.version);
      if (res.ok) {
        if (res.version > this.confirmed.version) this.confirmed = { doc: next, env, fk, version: res.version };
        this.remember(value, res.version);
        return;
      }
      // Retry on the winner (a deleted key has no value but keeps its version).
      cur = res.value ? await this.open(res.value, res.version) : { doc: emptyDoc(), env: null, fk: null, version: res.version };
    }
    throw new Error("Folders changed elsewhere too often; try again");
  }

  private async open(b64: string, version: number): Promise<Opened> {
    try {
      return await this.decrypt(b64, version);
    } catch (err) {
      throw err instanceof FolderReadOnlyError ? err : new FolderUnreadableError(err instanceof Error ? err.message : "unreadable folders");
    }
  }

  private async decrypt(b64: string, version: number): Promise<Opened> {
    const env = JSON.parse(dec.decode(decodeBase64(b64))) as Envelope;
    if (env.v !== FOLDERS_VERSION) throw new FolderReadOnlyError("Folders were saved by a newer Happy version");
    let fk: Uint8Array | null = null;
    if (env.keys?.account) {
      try {
        fk = await openDataEncryptionKey(decodeBase64(env.keys.account), this.keys);
      } catch {
        /* fall back to the legacy wrap */
      }
    }
    if (!fk && env.keys?.legacy) {
      const w = decryptLegacyJson(decodeBase64(env.keys.legacy), this.keys.secret) as { k?: unknown };
      if (typeof w.k === "string") fk = decodeBase64(w.k);
    }
    if (!fk || fk.length !== 32) throw new Error("no readable folder key");
    const raw = await decryptDataKeyJson(decodeBase64(env.data), await importAesKey(fk));
    return { doc: parseDoc(markDecrypted(raw)), env, fk, version };
  }

  private async seal(doc: FolderDoc, cur: Opened): Promise<{ value: string; env: Envelope; fk: Uint8Array }> {
    const fk = cur.fk ?? randomBytes(32);
    const wrap = { k: encodeBase64(fk) };
    const keys = { ...cur.env?.keys, machines: { ...cur.env?.keys.machines } };
    keys.account ??= encodeBase64(concatBytes(new Uint8Array([0]), encryptForPublicKey(fk, this.keys.content.publicKey)));
    keys.legacy ??= encodeBase64(encryptLegacyJson(wrap, this.keys.secret));
    for (const [id, cipher] of this.machineCiphers()) keys.machines[id] ??= await cipher.encrypt(wrap);
    if (Object.keys(keys.machines).length === 0) delete (keys as Envelope["keys"]).machines;
    const data = encodeBase64(await encryptDataKeyJson(doc, await importAesKey(fk)));
    const env: Envelope = { v: FOLDERS_VERSION, keys, data };
    return { value: encodeBase64(enc.encode(JSON.stringify(env))), env, fk };
  }
}
