import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { sessionsKey, type Account, type SessionItem } from "@/lib/sync/account";
import { sessionQuery } from "./queries";

it("a page about one session ignores the others' events", async () => {
  const qc = new QueryClient();
  const list = ["a", "b"].map((id) => ({ id, activeAt: 1 }) as SessionItem);
  const account = { fetchSessions: () => Promise.resolve(list) } as unknown as Account;
  // What useQuery tracks for a caller reading `data` and `isPending`.
  const observer = new QueryObserver(qc, { ...sessionQuery(account, "a"), notifyOnChangeProps: ["data", "isPending"] });
  const seen: (number | undefined)[] = [];
  const stop = observer.subscribe((r) => seen.push(r.data?.activeAt));
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const beat = (id: string, activeAt: number) => qc.setQueryData<SessionItem[]>(sessionsKey, (l) => l?.map((s) => (s.id === id ? { ...s, activeAt } : s)));
  await settle();
  expect(seen).toEqual([1]);
  beat("b", 2);
  await settle();
  expect(seen).toEqual([1]);
  beat("a", 3);
  await settle();
  expect(seen).toEqual([1, 3]);
  // Deleted: listed no more, which is not the same as still loading.
  qc.setQueryData<SessionItem[]>(sessionsKey, (l) => l?.filter((s) => s.id !== "a"));
  await settle();
  expect(observer.getCurrentResult()).toMatchObject({ data: undefined, isPending: false });
  stop();
});
