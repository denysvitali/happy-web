// The session list in the query cache, and the edits to it.
//
// `list()` and the cached query are the whole list or nothing. While a long
// cached list is still being decrypted, what is known of it is in `partial`
// instead: a separate place with a separate type, so that whatever reasons
// about all sessions (read marks, unread baselines, Inbox counts, saving,
// deletions) cannot take a part for the whole. Only what shows sessions one by
// one reads it: the sidebar's rows and a page about one session.
//
// Every edit of the list copies it and re-derives the sidebar, so socket events
// are collected per session and applied together.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { SessionItem } from "./account";
import { Store } from "./store";

export type SessionPatch = (s: SessionItem) => SessionItem;

export interface PartialList {
  /** Every session that is not archived, with its relatives (`earlyRows`);
   * undefined until those are decrypted. */
  current: readonly SessionItem[] | undefined;
  /** Sessions opened by link in the meantime, listed in `current` or not. */
  opened: readonly SessionItem[];
}

const NOTHING: PartialList = { current: undefined, opened: [] };

/** `list` with its items' patches; the same array when nothing changed. */
function patched(list: readonly SessionItem[], patches: ReadonlyMap<string, SessionPatch[]>): readonly SessionItem[] {
  let changed = false;
  const next = list.map((s) => {
    const fns = patches.get(s.id);
    if (!fns) return s;
    const out = fns.reduce((cur, fn) => fn(cur), s);
    if (out !== s) changed = true;
    return out;
  });
  return changed ? next : list;
}

export class SessionPatches {
  /** Undefined once the list is whole; a reader looks for that one first. */
  readonly partial = new Store<PartialList | undefined>(NOTHING);
  private pending = new Map<string, SessionPatch[]>();
  /** Patches of sessions `partial` lacks, for when the cache brings them. */
  private held = new Map<string, SessionPatch[]>();
  /** Sessions removed while the list was partial. */
  private gone = new Set<string>();

  constructor(
    private readonly qc: QueryClient,
    private readonly key: QueryKey,
  ) {}

  /** Holds `fn` until the next apply(). Return the same object for "no change". */
  add(id: string, fn: SessionPatch): void {
    const fns = this.pending.get(id);
    if (fns) fns.push(fn);
    else this.pending.set(id, [fn]);
  }

  /** One pass over the list, whatever is pending; patches of unlisted sessions are dropped. */
  apply(): void {
    if (this.pending.size === 0) return;
    const pending = this.pending;
    this.pending = new Map();
    const whole = this.whole();
    if (!whole) return this.applyPartial(pending);
    const next = patched(whole, pending);
    if (next !== whole) this.qc.setQueryData(this.key, next);
  }

  /** The whole list with everything pending applied; undefined until it is known. */
  list(): SessionItem[] | undefined {
    this.apply();
    return this.whole();
  }

  /** One session, wherever it is known from. */
  find(id: string): SessionItem | undefined {
    this.apply();
    const p = this.partial.get();
    return (this.whole() ?? [...(p?.current ?? []), ...(p?.opened ?? [])]).find((s) => s.id === id);
  }

  showCurrent(items: readonly SessionItem[]): void {
    this.join({ current: items });
  }

  showOpened(item: SessionItem): void {
    this.join({ opened: [...(this.partial.get()?.opened ?? []), item] });
  }

  /** The cache is decrypted: `ids` is all of it, `items` those `partial` lacked.
   * What `partial` has is newer, for it was patched on the way. */
  complete(ids: Iterable<string>, items: ReadonlyMap<string, SessionItem>, sort: (list: SessionItem[]) => SessionItem[]): void {
    if (this.whole()) return;
    this.apply();
    const p = this.partial.get();
    const known = new Map([...(p?.opened ?? []), ...(p?.current ?? [])].map((s) => [s.id, s]));
    const rest = [...items.values()].filter((s) => !known.has(s.id));
    for (const s of patched(rest, this.held)) known.set(s.id, s);
    const list = [...ids].filter((id) => !this.gone.has(id)).flatMap((id) => known.get(id) ?? []);
    this.qc.setQueryData(this.key, sort(list));
    this.close();
  }

  /** Takes a session off the list. The result puts it back. */
  remove(id: string): () => void {
    const prev = this.find(id);
    if (this.whole()) this.qc.setQueryData<SessionItem[]>(this.key, (l) => l?.filter((s) => s.id !== id));
    const p = this.partial.get();
    const listed = !!p?.current?.some((s) => s.id === id);
    if (p) {
      this.gone.add(id);
      const without = (l: readonly SessionItem[]) => l.filter((s) => s.id !== id);
      this.partial.set({ current: p.current && without(p.current), opened: without(p.opened) });
    }
    return () => {
      this.gone.delete(id);
      if (!prev) return;
      if (this.whole()) return void this.qc.setQueryData<SessionItem[]>(this.key, (l) => (!l || l.some((s) => s.id === id) ? l : [...l, prev]));
      const now = this.partial.get();
      if (listed && now?.current) this.partial.set({ ...now, current: [...now.current, prev] });
    };
  }

  private whole(): SessionItem[] | undefined {
    const list = this.qc.getQueryData<SessionItem[]>(this.key);
    // A listing from the server got here first; it knows better than anything held.
    if (list && this.partial.get()) this.close();
    return list;
  }

  private close(): void {
    this.partial.set(undefined);
    this.held.clear();
    this.gone.clear();
  }

  /** Newly decrypted sessions, with the patches that arrived before them. */
  private join(add: Partial<PartialList>): void {
    this.apply();
    const p = this.partial.get();
    if (!p || this.whole()) return;
    const fresh = (l: readonly SessionItem[]) => patched(l.filter((s) => !this.gone.has(s.id)), this.held);
    const next: PartialList = { current: add.current ? fresh(add.current) : p.current, opened: add.opened ? fresh(add.opened) : p.opened };
    this.partial.set(next);
    for (const s of [...(next.current ?? []), ...next.opened]) this.held.delete(s.id);
  }

  private applyPartial(pending: ReadonlyMap<string, SessionPatch[]>): void {
    const p = this.partial.get();
    if (!p) return;
    const next: PartialList = { current: p.current && patched(p.current, pending), opened: patched(p.opened, pending) };
    if (next.current !== p.current || next.opened !== p.opened) this.partial.set(next);
    const known = new Set([...(p.current ?? []), ...p.opened].map((s) => s.id));
    for (const [id, fns] of pending) if (!known.has(id)) this.held.set(id, [...(this.held.get(id) ?? []), ...fns]);
  }
}
