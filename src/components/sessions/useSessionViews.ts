import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useAccount } from "@/app/auth";
import { clock } from "@/app/hooks";
import { statusOf } from "@/app/status";
import { machinesKey, sessionsKey, type Account, type MachineItem, type SessionItem } from "@/lib/sync/account";
import { ListOrder, type SessionView } from "@/lib/sync/sessionList";
import { SessionViews, type ViewSnapshot } from "@/lib/sync/sessionViews";

/** One order for every list in the tab (sidebar, overview), so they agree. */
export const sessionOrder = new ListOrder();

/** `loaded` and all the lists here are about every session, or empty until all
 * are known. `early` is what can be shown before that: the sessions that are
 * not archived (`Account.partial`). Only what lists sessions row by row uses
 * it, through `rowsOf`; whatever counts or decides must wait for `loaded`. */
export interface LiveSnapshot extends ViewSnapshot {
  early: ViewSnapshot | undefined;
}

/** The rows there are to show, all of them or the early ones. */
export const rowsOf = (s: LiveSnapshot): ViewSnapshot => (s.loaded ? s : (s.early ?? s));

/**
 * Feeds one account's SessionViews and tells React when its snapshot changes.
 * Everything a burst of events touches lands in one update; a hidden tab
 * derives nothing until it is looked at again.
 * It only reads the query cache: the Sidebar mounts the queries.
 */
export class LiveViews {
  private readonly model = new SessionViews(statusOf, sessionOrder);
  private readonly earlyModel = new SessionViews(statusOf, sessionOrder);
  private readonly listeners = new Set<() => void>();
  private detach: (() => void) | undefined;
  private queued = false;
  private whole: ViewSnapshot | undefined;
  private snap: LiveSnapshot;

  constructor(
    private readonly account: Account,
    private readonly qc: QueryClient,
  ) {
    this.snap = this.read();
  }

  get = (): LiveSnapshot => {
    // Nobody listens yet (first render): there are no events to rely on.
    if (!this.detach) this.snap = this.read();
    return this.snap;
  };

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    this.detach ??= this.attach();
    return () => {
      this.listeners.delete(l);
      if (this.listeners.size > 0) return;
      this.detach?.();
      this.detach = undefined;
    };
  };

  private read(): LiveSnapshot {
    const { account, qc } = this;
    const sessions = qc.getQueryData<SessionItem[]>(sessionsKey);
    const current = sessions ? undefined : account.partial.get()?.current;
    const inputs = {
      machines: qc.getQueryData<MachineItem[]>(machinesKey),
      presence: account.presence.get(),
      unread: account.unread.labels.get(),
      inbox: account.inbox.states.get(),
      now: clock.get(),
    };
    const whole = this.model.update({ sessions, ...inputs });
    const early = current && this.earlyModel.update({ sessions: current, ...inputs });
    if (whole === this.whole && early === this.snap.early) return this.snap;
    this.whole = whole;
    return { ...whole, early };
  }

  private flush = (): void => {
    this.queued = false;
    if (!this.detach || document.visibilityState === "hidden") return;
    const next = this.read();
    if (next === this.snap) return;
    this.snap = next;
    for (const l of this.listeners) l();
  };

  private changed = (): void => {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(this.flush);
  };

  private attach(): () => void {
    const { account } = this;
    const stops = [account.partial, account.presence, account.unread.labels, account.inbox.states, sessionOrder.held, clock].map((s) => s.subscribe(this.changed));
    stops.push(
      this.qc.getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.action.type === "success" && (e.query.queryKey[0] === sessionsKey[0] || e.query.queryKey[0] === machinesKey[0])) this.changed();
      }),
    );
    document.addEventListener("visibilitychange", this.changed);
    stops.push(() => document.removeEventListener("visibilitychange", this.changed));
    // What changed between the first render and this subscription.
    this.changed();
    return () => stops.forEach((stop) => stop());
  }
}

const live = new WeakMap<Account, LiveViews>();

function useLive(): LiveViews {
  const account = useAccount();
  const qc = useQueryClient();
  let l = live.get(account);
  if (!l) live.set(account, (l = new LiveViews(account, qc)));
  return l;
}

/** The part of the live list `select` picks; re-renders only when that part
 * changes, so pick `layout` over `views` wherever rows are only arranged. */
export function useSessionViews<T>(select: (s: LiveSnapshot) => T): T {
  const l = useLive();
  return useSyncExternalStore(l.subscribe, () => select(l.get()));
}

/** Reads the live list on demand (event handlers), without subscribing. */
export function useReadViews(): () => LiveSnapshot {
  return useLive().get;
}

/** `v` as it is now: `layout` rows carry the arrangement, not the latest text. */
export function useLiveView(v: SessionView): SessionView {
  return useSessionViews((s) => {
    const { views, at } = rowsOf(s);
    return views[at.get(v.id) ?? -1] ?? v;
  });
}
