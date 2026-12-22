// Read state shared by the user's browsers: each session's last seen message
// seq (unread badges) and the Inbox triage. A KV entry, a legacy secretbox
// under the master secret (only apps read it). Both halves merge without
// coordination, so a lost write race just merges and retries:
// - `seen` takes the max per session,
// - `inbox` keeps the entry with the newest `at` per message (last writer wins).
// A second entry of the same shape, `read-state-recent`, is merged on top. It is
// for marks newer than the big one, so that a write can be 1 KB, not 100. It is
// only read so far: writing it waits until no open tab predates this reader
// (README "Read state").
// localStorage stays the per-browser cache; this only carries it across.
import type { ApiClient } from "../api/client";
import { decodeBase64, encodeBase64 } from "../crypto/base64";
import { decryptLegacyJson, encryptLegacyJson } from "../crypto/primitives";
import { parseTriage, type InboxEntryState } from "./inbox";
import { parseSeen } from "./unread";

export const READ_KV_KEY = "read-state";
export const READ_RECENT_KV_KEY = "read-state-recent";
export const READ_VERSION = 1;

export const isReadKey = (key: string) => key === READ_KV_KEY || key === READ_RECENT_KV_KEY;
/** Inbox entries kept in the document, newest `at` first. */
const MAX_INBOX = 2000;
const MAX_ATTEMPTS = 5;
/** Seen marks move on every agent reply in an open chat, and each write re-uploads
 * the whole ~90 KB document (then fans out to every browser), so they ride along at
 * most this often; hiding the tab flushes at once. */
export const SEEN_SYNC_MS = 30_000;
/** Inbox triage is a deliberate action other devices should show soon. */
export const TRIAGE_SYNC_MS = 2_000;
/** How long the first load waits for a failing or stuck `read-state-recent`. */
export const RECENT_WAIT_MS = 10_000;
const RECENT_RETRY_MS = 1_000;
/** Opening the big entry takes ~50 ms of a cold start, so it waits for the
 * browser to be idle (the first list is painted), but no longer than this. */
const IDLE_WAIT_MS = 500;

const whenIdle = (f: () => void) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(f, { timeout: IDLE_WAIT_MS });
  else setTimeout(f, 0);
};

export interface ReadDoc {
  seen: Record<string, number>;
  inbox: Record<string, InboxEntryState>;
}

export const emptyReadDoc = (): ReadDoc => ({ seen: {}, inbox: {} });

/** null: written by a newer version (left alone). */
export function parseReadDoc(raw: unknown): ReadDoc | null {
  if (!raw || typeof raw !== "object") return emptyReadDoc();
  const r = raw as Record<string, unknown>;
  if (r.v !== READ_VERSION) return null;
  return { seen: parseSeen(r.seen) ?? {}, inbox: parseTriage(r.inbox) };
}

const atOf = (s: InboxEntryState | undefined) => s?.at ?? 0;
/** Key-order independent form, so equal entries compare equal. */
const canon = (s: InboxEntryState | undefined) => (s ? JSON.stringify([s.read, s.done, s.reply, s.repliedAt, s.at, s.laterUntil]) : "");
const sameEntry = (a: InboxEntryState | undefined, b: InboxEntryState | undefined) => canon(a) === canon(b);

/** Whether `b`'s entry should replace `a`'s (newer, ties broken by content). */
export function newerEntry(a: InboxEntryState | undefined, b: InboxEntryState): boolean {
  if (!a) return true;
  const d = atOf(b) - atOf(a);
  return d > 0 || (d === 0 && canon(b) > canon(a));
}

export function mergeReadDocs(a: ReadDoc, b: ReadDoc): ReadDoc {
  const seen = { ...a.seen };
  for (const [id, seq] of Object.entries(b.seen)) if (seq > (seen[id] ?? -1)) seen[id] = seq;
  const inbox = { ...a.inbox };
  for (const [k, s] of Object.entries(b.inbox)) if (newerEntry(inbox[k], s)) inbox[k] = s;
  return { seen, inbox };
}

/** Drops sessions `keep` no longer lists, and the oldest Inbox entries past the cap. */
export function pruneReadDoc(d: ReadDoc, keep: ((sessionId: string) => boolean) | null): ReadDoc {
  const seen = keep ? Object.fromEntries(Object.entries(d.seen).filter(([id]) => keep(id))) : d.seen;
  let entries = Object.entries(d.inbox);
  if (keep) entries = entries.filter(([k]) => keep(k.slice(0, k.indexOf("/"))));
  if (entries.length > MAX_INBOX) entries = entries.sort((x, y) => atOf(y[1]) - atOf(x[1])).slice(0, MAX_INBOX);
  return { seen, inbox: Object.fromEntries(entries) };
}

/** Whether `next` holds anything `base` lacks. */
export function differs(next: ReadDoc, base: ReadDoc): boolean {
  return (
    Object.entries(next.seen).some(([id, seq]) => base.seen[id] !== seq) ||
    Object.entries(next.inbox).some(([k, s]) => !sameEntry(base.inbox[k], s))
  );
}

export interface ReadSyncHooks {
  /** This browser's current state. */
  local(): ReadDoc;
  /** Folds a remote document into the local state. */
  apply(remote: ReadDoc): void;
  /** Sessions still listed, or null before the first list. */
  keep(): ((sessionId: string) => boolean) | null;
}

export class ReadSync {
  private base = emptyReadDoc();
  private recent = emptyReadDoc();
  private version = -1;
  private recentVersion = -1;
  /** False until loaded, and for good on a newer or unreadable `read-state`. */
  private writable = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = Infinity;
  private chain: Promise<unknown> = Promise.resolve();
  /** Opens the loaded entry now instead of when the browser is idle. */
  private open: (() => void) | undefined;
  private loaded!: () => void;
  /**
   * Settles after the first load, even a failed one. A fresh browser counts
   * unread only then: its first-run "all seen" baseline must start from the
   * shared marks (both entries), or writing it would clear every other
   * browser's badges.
   */
  readonly ready = new Promise<void>((resolve) => (this.loaded = resolve));

  constructor(
    private readonly api: ApiClient,
    private readonly secret: Uint8Array,
    private readonly hooks: ReadSyncHooks,
  ) {}

  async load(): Promise<void> {
    const recent = this.loadRecent();
    try {
      const e = await this.api.getKv(READ_KV_KEY);
      this.open?.(); // an earlier load's
      await new Promise<void>((done) => {
        const open = () => {
          if (this.open !== open) return;
          this.open = undefined;
          try {
            this.adoptLoaded(e);
          } finally {
            done();
          }
        };
        this.open = open;
        whenIdle(open);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([recent, new Promise((r) => (timer = setTimeout(r, RECENT_WAIT_MS)))]);
      clearTimeout(timer);
    } catch {
      // Offline or server error: stay local; the next reconnect reloads.
    }
    this.loaded();
  }

  private adoptLoaded(e: { value: string; version: number } | null): void {
    if (e && e.version < this.version) return; // a live update overtook the answer
    if (e && e.version === this.version) return this.share(); // a reconnect: nothing new to open
    this.adopt(e?.value ?? null, e?.version ?? -1);
  }

  /** Never throws. Used whenever it arrives, even after `load` gave up on it. */
  private async loadRecent(): Promise<void> {
    for (let left = 3; left > 0; left--) {
      try {
        const e = await this.api.getKv(READ_RECENT_KV_KEY);
        if (e && e.version >= this.recentVersion) this.adoptRecent(e.value, e.version);
        return;
      } catch {
        if (left > 1) await new Promise((r) => setTimeout(r, RECENT_RETRY_MS));
      }
    }
  }

  /** A `kv-batch-update` for one of our keys (`isReadKey`). */
  onKvChange(value: string | null | undefined, version: number, key = READ_KV_KEY): void {
    if (key === READ_RECENT_KV_KEY) {
      if (version > this.recentVersion) this.adoptRecent(value ?? null, version);
    } else if (version > this.version) this.adopt(value ?? null, version);
  }

  /** The local state changed: write it within `withinMs`. Coalesces: a pending
   * write is only ever brought forward, never pushed back, so a steady stream of
   * changes still gets written. */
  schedule(withinMs = SEEN_SYNC_MS): void {
    if (!this.writable) return;
    const due = Date.now() + withinMs;
    if (due >= this.due) return;
    clearTimeout(this.timer);
    this.due = due;
    this.timer = setTimeout(() => void this.flush(), withinMs);
  }

  /** Writes now (the tab is being hidden). */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.due = Infinity;
    this.open?.(); // without it nothing may be written
    const run = this.chain.then(() => this.write());
    this.chain = run.catch(() => undefined);
    return run.catch(() => undefined);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.due = Infinity;
  }

  /** null: unreadable, or written by a newer version. */
  private decode(value: string | null): ReadDoc | null {
    try {
      return value ? parseReadDoc(decryptLegacyJson(decodeBase64(value), this.secret)) : emptyReadDoc();
    } catch {
      return null;
    }
  }

  private adopt(value: string | null, version: number): void {
    const doc = this.decode(value);
    this.version = version;
    this.writable = doc !== null; // never overwrite a document we can't read
    if (!doc) return;
    this.base = doc;
    this.adopted(doc);
  }

  /** Never written here, so one we can't read only goes unused. */
  private adoptRecent(value: string | null, version: number): void {
    this.recentVersion = version;
    const doc = this.decode(value);
    if (!doc) return;
    this.recent = doc;
    this.adopted(doc);
  }

  private adopted(doc: ReadDoc): void {
    this.hooks.apply(doc);
    this.share();
  }

  private share(): void {
    if (this.hasNews()) this.schedule(TRIAGE_SYNC_MS);
  }

  /** Whether this browser knows something neither entry has. Asked on every
   * change and page hide, so it builds no merged documents (~10 ms). */
  private hasNews(): boolean {
    const { base, recent } = this;
    const local = this.hooks.local();
    const keep = this.hooks.keep() ?? (() => true);
    for (const [id, seq] of Object.entries(local.seen)) {
      if (seq > (base.seen[id] ?? -1) && seq > (recent.seen[id] ?? -1) && keep(id)) return true;
    }
    return Object.entries(local.inbox).some(
      ([k, s]) => newerEntry(base.inbox[k], s) && newerEntry(recent.inbox[k], s) && keep(k.slice(0, k.indexOf("/"))),
    );
  }

  /** What the other browsers can already see. */
  private remote(): ReadDoc {
    return mergeReadDocs(this.base, this.recent);
  }

  private next(): ReadDoc {
    return pruneReadDoc(mergeReadDocs(this.remote(), this.hooks.local()), this.hooks.keep());
  }

  private async write(): Promise<void> {
    for (let i = 0; i < MAX_ATTEMPTS && this.writable; i++) {
      if (!this.hasNews()) return;
      const next = this.next();
      // An Inbox entry past the cap is news, but not kept.
      if (!differs(next, this.remote())) return;
      const value = encodeBase64(encryptLegacyJson({ v: READ_VERSION, ...next }, this.secret));
      const res = await this.api.putKv(READ_KV_KEY, value, this.version);
      if (res.ok) {
        if (res.version > this.version) {
          this.base = next;
          this.version = res.version;
        }
        return;
      }
      this.adopt(res.value, res.version);
    }
  }
}
