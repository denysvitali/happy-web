// The query client and the queries that feed the session list; startup
// (login.ts) begins them before React renders, the hooks (hooks.ts) follow them.
import { QueryClient, queryOptions } from "@tanstack/react-query";
import { machinesKey, sessionsKey, type Account, type SessionItem } from "@/lib/sync/account";

// networkMode "always": TanStack's default parks queries/mutations after any
// `offline` event until an `online` one, but navigator.onLine lies on
// VPN-only routes (see `linkOf`), which left e.g. the file browser on its
// skeleton forever without ever sending the RPC. Real failures still error.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 2, refetchOnWindowFocus: false, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});

export const sessionsQuery = (account: Account) =>
  queryOptions({
    queryKey: sessionsKey,
    queryFn: ({ signal }): Promise<SessionItem[]> => account.fetchSessions(signal),
    // The socket keeps it current and reconnects refetch; a refetch is a cheap delta.
    staleTime: 5 * 60_000,
  });

/** One session out of the list; `data` is undefined when it is not listed. */
export const sessionQuery = (account: Account, id: string) =>
  queryOptions({ ...sessionsQuery(account), select: (list: SessionItem[]) => list.find((s) => s.id === id) });

export const machinesQuery = (account: Account) =>
  queryOptions({
    queryKey: machinesKey,
    queryFn: ({ signal }) => account.fetchMachines(signal),
    staleTime: 60_000,
  });

/** Settles once `qc` holds the session list, from the cache or the server. */
export function listed(qc: QueryClient): Promise<void> {
  return until(() => qc.getQueryData(sessionsKey) !== undefined, (l) => qc.getQueryCache().subscribe(l));
}

/** Settles once there are rows to show: the list, or the first part of a long one. */
export function rowsReady(qc: QueryClient, account: Account): Promise<void> {
  return Promise.race([listed(qc), until(() => !!account.partial.get()?.current, account.partial.subscribe)]);
}

function until(done: () => boolean, subscribe: (l: () => void) => () => void): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = subscribe(() => {
      if (!done()) return;
      stop();
      resolve();
    });
  });
}
