import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { accountSettingsKey, type Account } from "@/lib/sync/account";
import type { AccountSettings } from "@/lib/sync/profiles";
import type { Store } from "@/lib/sync/store";
import { useAccount } from "./auth";
import { machinesQuery, sessionQuery, sessionsQuery } from "./queries";

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

export function useSessions() {
  return useQuery(sessionsQuery(useAccount()));
}

/** `useSessions` for a page about one session: other sessions' events do not
 * re-render it, and it need not wait for a long list to be decrypted. */
export function useSession(id: string) {
  const account = useAccount();
  const { data, isPending } = useQuery(useMemo(() => sessionQuery(account, id), [account, id]));
  const early = useSyncExternalStore(account.partial.subscribe, () => {
    const p = account.partial.get();
    return isPending ? (p?.current?.find((s) => s.id === id) ?? p?.opened.find((s) => s.id === id)) : undefined;
  });
  const waiting = isPending && !early;
  useEffect(() => {
    if (waiting) void account.openEarly(id);
  }, [account, id, waiting]);
  return { data: data ?? early, isPending: waiting };
}

export function useMachines() {
  return useQuery(machinesQuery(useAccount()));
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
