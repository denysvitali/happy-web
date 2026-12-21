// Edits to the cached session list. Every edit copies the list and re-derives
// the sidebar, so socket events are collected per session and applied together.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { SessionItem } from "./account";

export type SessionPatch = (s: SessionItem) => SessionItem;

export class SessionPatches {
  private pending = new Map<string, SessionPatch[]>();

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
    this.qc.setQueryData<SessionItem[]>(this.key, (list) => {
      let changed = false;
      const next = list?.map((s) => {
        const fns = pending.get(s.id);
        if (!fns) return s;
        const patched = fns.reduce((cur, fn) => fn(cur), s);
        if (patched !== s) changed = true;
        return patched;
      });
      return changed ? next : undefined;
    });
  }

  /** The list with everything pending applied. */
  list(): SessionItem[] | undefined {
    this.apply();
    return this.qc.getQueryData<SessionItem[]>(this.key);
  }
}
