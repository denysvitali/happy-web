// The session list as the server last sent it (encrypted rows), merged from
// lite, delta and active-session fetches, and kept in IndexedDB so a reload
// paints the list at once and then asks only for what changed.
//
// Two blind spots of `changedSince` shape the rules here: it never reports
// deletions, and new messages do not move a row's updatedAt. Both are covered
// by the id check (omit=metadata: cheap columns of every row, no ciphertext),
// which drops deleted rows, refreshes seq/lastSeq/flags and names rows whose
// metadata version moved. Servers without omit=metadata get a daily full
// listing instead. Live sessions also get lastSeq from /v2/sessions/active,
// and the socket patches the rest.
import { z } from "zod/mini";
import type { KnownVersions } from "../api/client";
import { sessionRow, type SessionRow } from "../api/schemas";
import { tx } from "../auth/storage";
import { mapSliced } from "../slices";

/** Without the id check (older servers), a full listing at most this often so
 * rows deleted while this browser was away drop out. It is the expensive call
 * (~4 KB of encrypted metadata per session, all pages); a ghost row also drops
 * when its chat opens (404). */
export const FULL_SYNC_MS = 24 * 60 * 60_000;
/** The id check runs on the first fetch of each page load and at most this often after. */
export const ID_CHECK_MS = 10 * 60_000;
/** More rows than this to re-read one by one after an id check → one full listing instead. */
export const MAX_REFETCH = 20;
/** Deltas reach back this far before the newest row seen: commits can land out of order. */
export const DELTA_OVERLAP_MS = 60_000;

/** Sessions named as known per request (the server takes 5000). */
const MAX_KNOWN = 1000;

export interface ListState {
  rows: Map<string, SessionRow>;
  /** When the last full (non-delta) listing finished; 0 = never. */
  fullAt: number;
}

export const emptyList = (): ListState => ({ rows: new Map(), fullAt: 0 });

/** `changedSince` for the next fetch, or undefined when it must be a full
 * listing: never listed, or (`maxAge`, without the id check) too long ago. */
export function changedSinceFor(state: ListState, now: number, maxAge = FULL_SYNC_MS): number | undefined {
  if (!state.fullAt || now - state.fullAt > maxAge) return undefined;
  let newest = 0;
  for (const r of state.rows.values()) newest = Math.max(newest, r.updatedAt);
  return Math.max(0, newest - DELTA_OVERLAP_MS);
}

/** The versions in `rows` the server need not send again. A field that is empty
 * here is never claimed, nor is version 0: lite rows carry that for a state
 * they left out. */
export function knownVersions(rows: readonly SessionRow[]): KnownVersions {
  const out: KnownVersions = {};
  for (const r of rows) {
    if (!r.metadata) continue;
    out[r.id] = { metadataVersion: r.metadataVersion, ...(r.agentState && r.agentStateVersion > 0 && { agentStateVersion: r.agentStateVersion }) };
  }
  return out;
}

/** Puts back what the server left out of `rows` because `held`, the rows given
 * to `knownVersions`, has it. */
export function fillKnown(rows: readonly SessionRow[], held: readonly SessionRow[]): SessionRow[] {
  const by = new Map(held.map((r) => [r.id, r]));
  return rows.map((r) => {
    const h = by.get(r.id);
    if (!h) return r;
    const next = { ...r };
    if (!r.metadata && h.metadataVersion === r.metadataVersion) Object.assign(next, { metadata: h.metadata, dataEncryptionKey: h.dataEncryptionKey });
    if (!r.agentState && h.agentStateVersion > 0 && h.agentStateVersion === r.agentStateVersion) next.agentState = h.agentState;
    return next;
  });
}

/** Rows a delta or the live list may well return, so worth naming as known. */
export const likelyListed = (rows: Iterable<SessionRow>, since: number): SessionRow[] =>
  [...rows].filter((r) => r.active || r.updatedAt > since || r.activeAt > since).slice(0, MAX_KNOWN);

const newerStamp = (a: SessionRow["lastMessage"], b: SessionRow["lastMessage"]) => (!a ? b : !b ? a : b.seq > a.seq ? b : a);

/** A lite row keeps the agentState it was sent without while its session is
 * alive; a dead one drops it (nothing it asks can be answered any more, and
 * the chat reloads it on open). */
function keepState(r: SessionRow, old: SessionRow | undefined): SessionRow {
  // lastSeq only grows; a single-row read may not carry it at all.
  const lastSeq = Math.max(r.lastSeq ?? 0, old?.lastSeq ?? 0) || undefined;
  const next = { ...r, lastSeq, lastMessage: newerStamp(old?.lastMessage, r.lastMessage) };
  // A socket update may have overtaken this answer.
  if (old && old.metadataVersion > r.metadataVersion) Object.assign(next, { metadata: old.metadata, metadataVersion: old.metadataVersion, dataEncryptionKey: old.dataEncryptionKey });
  if (!r.agentState && r.active && old?.agentState) {
    next.agentState = old.agentState;
    next.agentStateVersion = old.agentStateVersion;
  }
  return next;
}

/** Live rows are full rows: they win, except for a newer metadata version
 * the (separately fetched) listing already has. */
function overlayLive(base: SessionRow, live: SessionRow): SessionRow {
  const meta = base.metadataVersion > live.metadataVersion ? base : live;
  const state = base.agentStateVersion > live.agentStateVersion ? base : live;
  return {
    ...live,
    metadata: meta.metadata,
    metadataVersion: meta.metadataVersion,
    agentState: state.agentState,
    agentStateVersion: state.agentStateVersion,
    lastSeq: Math.max(base.lastSeq ?? 0, live.lastSeq ?? 0) || undefined,
    lastMessage: newerStamp(base.lastMessage, live.lastMessage),
  };
}

/** `listed` is a full listing (`full`) or a delta; `live` is /v2/sessions/active (null if it failed). */
export function mergeRows(prev: ReadonlyMap<string, SessionRow>, listed: readonly SessionRow[], live: readonly SessionRow[] | null, full: boolean): Map<string, SessionRow> {
  const out = new Map<string, SessionRow>(full ? [] : prev);
  for (const r of listed) out.set(r.id, keepState(r, prev.get(r.id)));
  // Overlay only: rows come and go with the listing, never from a live row alone.
  for (const l of live ?? []) {
    const base = out.get(l.id);
    if (base) out.set(l.id, overlayLive(base, l));
  }
  return out;
}

export interface Checked {
  rows: Map<string, SessionRow>;
  /** Listed, but missing here or with newer metadata: re-read these. */
  refetch: string[];
  /** Rows whose cheap columns moved (seq, lastSeq, flags). */
  changed: Set<string>;
}

/** Applies an id check (`ids`: rows without metadata). Rows it lacks are
 * gone, except `keep` (seen in this pass's own fetches, which may be newer). */
export function checkRows(rows: ReadonlyMap<string, SessionRow>, ids: readonly SessionRow[], keep: ReadonlySet<string>): Checked {
  const out = new Map<string, SessionRow>();
  const refetch: string[] = [];
  const changed = new Set<string>();
  for (const r of ids) {
    const cur = rows.get(r.id);
    if (!cur || cur.metadataVersion < r.metadataVersion) refetch.push(r.id);
    if (!cur) continue;
    const lastSeq = Math.max(cur.lastSeq ?? 0, r.lastSeq ?? 0) || undefined;
    const same =
      cur.seq >= r.seq && cur.lastSeq === lastSeq && cur.active === r.active && cur.archived === r.archived && cur.activeAt >= r.activeAt && cur.lifecycleStateCleartext === r.lifecycleStateCleartext;
    if (same) {
      out.set(r.id, cur);
      continue;
    }
    changed.add(r.id);
    const next: SessionRow = { ...cur, seq: Math.max(cur.seq, r.seq), lastSeq, active: r.active, archived: r.archived, activeAt: Math.max(cur.activeAt, r.activeAt), lifecycleStateCleartext: r.lifecycleStateCleartext };
    if (!r.active) {
      next.agentState = "";
      next.agentStateVersion = 0;
    }
    out.set(r.id, next);
  }
  for (const id of keep) {
    const cur = rows.get(id);
    if (cur && !out.has(id)) out.set(id, cur);
  }
  return { rows: out, refetch, changed };
}

// ---- persistence ------------------------------------------------------------------

/** One record per row (key `["session-row", id]`), so a refresh writes the few
 * rows that changed, not the whole list; HEAD says whose they are. */
const HEAD = "session-list";
const ROW = "session-row";
const allRows = () => IDBKeyRange.bound([ROW], [ROW, []]);
/** Rows read per request: their copies arrive in tasks this big, not as one. */
const PAGE = 250;
/** The rows to show first (`earlyRows`). `kin` is sealed: which archived sessions
 * belong to current ones is only known from encrypted metadata. */
export interface StoredEarly {
  ids: string[];
  kin: Uint8Array;
}
const early = z.object({ ids: z.array(z.string()), kin: z.instanceof(Uint8Array) });
/** Older versions drop `early` when they save. */
const head = z.object({ v: z.literal(2), owner: z.string(), fullAt: z.number(), early: z.optional(early) });
const storedRow = z.object({ row: sessionRow, key: z.optional(z.instanceof(Uint8Array)) });

/** Resealed data keys (Cipher.resealed) by the wrapped key they came from. */
type Keys = Map<string, Uint8Array>;

export interface CachedList extends ListState {
  keys: Keys;
}

/** Lists no longer than this open whole: fast enough, and in one render. */
const EARLY_MIN = 300;

/**
 * The sessions to decrypt first when a long list opens: all that are not
 * archived, plus their relatives, i.e. the rest of any parent/child tree with
 * one of them in it. The sidebar arranges exactly these above its archive (a
 * folder shows a session's archived children under it), so nothing already on
 * screen moves when the others follow. Null when that would save too little.
 */
export function earlyRows(items: readonly { id: string; archived: boolean; meta: { parentSessionId?: string | undefined } }[]): { ids: string[]; kin: string[] } | null {
  if (items.length <= EARLY_MIN) return null;
  const parents = new Map(items.map((s) => [s.id, s.meta.parentSessionId]));
  const roots = new Map<string, string>();
  const rootOf = (id: string): string => {
    const path = new Set<string>();
    let at = id;
    for (let up = parents.get(at); !roots.has(at) && up && parents.has(up) && !path.has(at); up = parents.get(at)) {
      path.add(at);
      at = up;
    }
    const root = roots.get(at) ?? at;
    for (const x of path.add(at)) roots.set(x, root);
    return root;
  };
  const current = new Set(items.filter((s) => !s.archived).map((s) => rootOf(s.id)));
  const ids: string[] = [];
  const kin: string[] = [];
  for (const s of items) if (current.has(rootOf(s.id))) (s.archived ? kin : ids).push(s.id);
  return (ids.length + kin.length) * 2 > items.length ? null : { ids, kin };
}

/** `owner` ties the cache to one server + account; anything else reads as empty. */
export class ListCache {
  /** Rows as last read or written, compared by identity; null: unknown, so the next save rewrites everything. */
  private stored: ReadonlyMap<string, SessionRow> | null = null;
  private chain: Promise<void> = Promise.resolve();

  /** The head's `early`, kept by a save that has nothing newer. */
  private early: StoredEarly | undefined;

  constructor(private readonly owner: string) {}

  /** The rows to show first, before `load`; null when the last save named none. */
  async loadEarly(unseal: (kin: Uint8Array) => string[]): Promise<{ rows: SessionRow[]; keys: Keys } | null> {
    const found: IDBRequest<unknown>[] = [];
    await tx("cache", "readonly", (s) => {
      const h = s.get(HEAD) as IDBRequest<unknown>;
      h.onsuccess = () => {
        const p = head.safeParse(h.result);
        if (!p.success || p.data.owner !== this.owner || !p.data.early) return;
        for (const id of [...p.data.early.ids, ...unseal(p.data.early.kin)]) found.push(s.get([ROW, id]));
      };
      return h;
    });
    if (!found.length) return null;
    return this.parse(found.flatMap((r) => (r.result === undefined ? [] : [r.result])));
  }

  /** One row, for a page that cannot wait for the rest. */
  async loadRow(id: string): Promise<{ row: SessionRow; key?: Uint8Array | undefined } | null> {
    let h: IDBRequest<unknown> | undefined;
    const raw = await tx("cache", "readonly", (s) => {
      h = s.get(HEAD) as IDBRequest<unknown>;
      return s.get([ROW, id]) as IDBRequest<unknown>;
    });
    const p = head.safeParse(h?.result);
    const r = storedRow.safeParse(raw);
    return p.success && p.data.owner === this.owner && r.success ? r.data : null;
  }

  async load(): Promise<CachedList | null> {
    const raw: unknown[] = [];
    const h = await tx("cache", "readonly", (s) => {
      const page = (range: IDBKeyRange) => {
        const rows = s.getAll(range, PAGE) as IDBRequest<{ row?: { id?: unknown } }[]>;
        rows.onsuccess = () => {
          raw.push(...rows.result);
          // Rows are stored under their own id; anything else fails `parse`.
          const last = rows.result.at(-1)?.row?.id;
          if (typeof last === "string" && rows.result.length === PAGE) page(IDBKeyRange.bound([ROW, last], [ROW, []], true));
        };
      };
      page(allRows());
      return s.get(HEAD) as IDBRequest<unknown>;
    });
    const p = head.safeParse(h);
    if (!p.success || p.data.owner !== this.owner) return null;
    const parsed = await this.parse(raw);
    if (!parsed) return null; // a partial list would hide rows until the next id check
    const rows = new Map(parsed.rows.map((r) => [r.id, r]));
    this.stored = new Map(rows);
    this.early = p.data.early;
    return { rows, fullAt: p.data.fullAt, keys: parsed.keys };
  }

  /** Null when any record is not a row. */
  private async parse(raw: readonly unknown[]): Promise<{ rows: SessionRow[]; keys: Keys } | null> {
    const rows: SessionRow[] = [];
    const keys: Keys = new Map();
    for (const r of await mapSliced(raw, (x) => storedRow.safeParse(x))) {
      if (!r.success) return null;
      const { row, key } = r.data;
      rows.push(row);
      if (key && row.dataEncryptionKey) keys.set(row.dataEncryptionKey, key);
    }
    return { rows, keys };
  }

  /** Writes what changed since the last load or save. `early` names the rows to
   * show first next time; null: none, undefined: as before. */
  save(fullAt: number, rows: ReadonlyMap<string, SessionRow>, keyOf: (row: SessionRow) => Promise<Uint8Array | undefined>, early?: StoredEarly | null): Promise<void> {
    const next = new Map(rows);
    if (early !== undefined) this.early = early ?? undefined;
    const run = this.chain.then(() => this.write(fullAt, next, keyOf));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(fullAt: number, rows: ReadonlyMap<string, SessionRow>, keyOf: (row: SessionRow) => Promise<Uint8Array | undefined>): Promise<void> {
    const stored = this.stored;
    const changed = [...rows.values()].filter((r) => stored?.get(r.id) !== r);
    const records = await Promise.all(changed.map(async (row) => ({ row, key: await keyOf(row) })));
    this.stored = null;
    await tx("cache", "readwrite", (s) => {
      if (!stored) s.delete(allRows());
      else for (const id of stored.keys()) if (!rows.has(id)) s.delete([ROW, id]);
      for (const r of records) s.put(r, [ROW, r.row.id]);
      return s.put({ v: 2, owner: this.owner, fullAt, ...(this.early && { early: this.early }) }, HEAD);
    });
    this.stored = rows;
  }
}
