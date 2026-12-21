import { queryOptions, useQuery } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { accountSettingsKey, machinesKey, sessionsKey, type Account, type MachineItem, type SessionItem } from "@/lib/sync/account";
import type { AccountSettings } from "@/lib/sync/profiles";
import type { Store } from "@/lib/sync/store";
import { useAccount } from "./auth";

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

const sessionsQuery = (account: Account) => ({
  queryKey: sessionsKey,
  queryFn: ({ signal }: { signal: AbortSignal }) => account.fetchSessions(signal),
  // The socket keeps it current and reconnects refetch; a refetch is a cheap delta.
  staleTime: 5 * 60_000,
});

export function useSessions() {
  return useQuery<SessionItem[]>(sessionsQuery(useAccount()));
}

/** One session out of the list; `data` is undefined when it is not listed. */
export const sessionQuery = (account: Account, id: string) =>
  queryOptions({ ...sessionsQuery(account), select: (list: SessionItem[]) => list.find((s) => s.id === id) });

/** `useSessions` for a page about one session: other sessions' events do not re-render it. */
export function useSession(id: string) {
  const account = useAccount();
  return useQuery(useMemo(() => sessionQuery(account, id), [account, id]));
}

export function useMachines() {
  const account = useAccount();
  return useQuery<MachineItem[]>({
    queryKey: machinesKey,
    queryFn: ({ signal }) => account.fetchMachines(signal),
    staleTime: 60_000,
  });
}

/** Provider profiles and choices synced with the Happy app; write through `Account.updateAccountSettings`. */
export function useAccountSettings() {
  return useAccountSettingsOf(useAccount());
}

/** For trees outside the auth context (modals get the account as a prop). */
export function useAccountSettingsOf(account: Account) {
  return useQuery<AccountSettings>({
    queryKey: accountSettingsKey,
    queryFn: ({ signal }) => account.fetchAccountSettings(signal),
    staleTime: 60_000,
    retry: 1,
  });
}

/** The time, moving in steps of `ms` while anyone subscribes. One timer per
 * step, so everything on screen ticks together and in one render. */
class Clock {
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private now = Date.now();

  constructor(private readonly ms: number) {}

  get = (): number => {
    // Stopped: catch up, but hold still within one render.
    if (this.timer === undefined && Date.now() - this.now > 1000) this.now = Date.now();
    return this.now;
  };

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    this.timer ??= setInterval(() => {
      this.now = Date.now();
      for (const x of this.listeners) x();
    }, this.ms);
    return () => {
      this.listeners.delete(l);
      if (this.listeners.size > 0) return;
      clearInterval(this.timer);
      this.timer = undefined;
    };
  };
}

const clocks = new Map<number, Clock>();
const clockOf = (ms: number): Clock => {
  let c = clocks.get(ms);
  if (!c) clocks.set(ms, (c = new Clock(ms)));
  return c;
};

const TICK_MS = 15_000;
/** The clock presence windows and relative times follow. */
export const clock = clockOf(TICK_MS);

/** Re-renders every `ms` so time-based status (presence windows) updates. */
export function useNow(ms = TICK_MS): number {
  const c = clockOf(ms);
  return useSyncExternalStore(c.subscribe, c.get, c.get);
}
