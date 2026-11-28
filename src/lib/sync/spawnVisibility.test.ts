import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { HttpError } from "../api/http";
import type { SessionRow } from "../api/schemas";
import { deriveAccountKeys } from "../crypto/keys";
import { Account, sessionsKey, type SessionItem } from "./account";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake happy-server. Listings can lag a new row by `listLagMs` (a listing
 * coalesced into one that predates the row), while a single-row read already
 * has it, as seen on k2. */
function fakeServer(account: Account, listLagMs: number) {
  const rows = new Map<string, SessionRow>();
  const born = new Map<string, number>();
  let clock = 1_000_000;
  const row = (id: string, at: number): SessionRow => ({
    id,
    seq: 0,
    metadata: "AAAA",
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 0,
    dataEncryptionKey: null,
    active: true,
    archived: false,
    lifecycleStateCleartext: "",
    activeAt: at,
    createdAt: at,
    updatedAt: at,
  });
  const listed = () => [...rows.values()].filter((r) => Date.now() - (born.get(r.id) ?? 0) >= listLagMs);
  const api = account.api as unknown as Record<string, unknown>;
  const calls = { list: 0 };
  api.listSessions = async (o: { changedSince?: number } = {}) => {
    calls.list++;
    await sleep(5);
    return listed().filter((r) => o.changedSince === undefined || r.updatedAt > o.changedSince);
  };
  api.listActiveSessions = async () => listed().filter((r) => r.active);
  api.listSessionIds = async () => listed();
  api.getSession = async (id: string) => {
    const r = rows.get(id);
    if (!r) throw new HttpError(404, `/v1/sessions/${id}`, "not found");
    return r;
  };
  return {
    calls,
    add(id: string, at = Date.now() - 10_000) {
      clock += 1000;
      rows.set(id, row(id, clock));
      born.set(id, at);
    },
  };
}

async function setup(listLagMs: number) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const keys = await deriveAccountKeys(new Uint8Array(32).fill(7));
  const account = new Account("http://server", "token", keys, qc);
  const server = fakeServer(account, listLagMs);
  const observer = new QueryObserver<SessionItem[]>(qc, {
    queryKey: sessionsKey,
    queryFn: ({ signal }) => account.fetchSessions(signal),
    staleTime: 5 * 60_000,
  });
  const unsub = observer.subscribe(() => undefined);
  server.add("old");
  await qc.refetchQueries({ queryKey: sessionsKey });
  return { qc, account, server, unsub };
}

/** What ChatScreen renders for `id` without a lookup: the chat, "Starting session…", or "Session not found". */
function screen(qc: QueryClient, account: Account, id: string): "chat" | "starting" | "not-found" {
  if (qc.getQueryData<SessionItem[]>(sessionsKey)?.some((s) => s.id === id)) return "chat";
  return account.spawning.get().has(id) ? "starting" : "not-found";
}

async function spawnAndWatch(listLagMs: number) {
  const { qc, account, server, unsub } = await setup(listLagMs);
  // The daemon registers the row and the server announces it before the RPC returns.
  (account as unknown as { rpc: unknown }).rpc = async (_m: string, _method: string, _s: unknown, req: { sessionId?: string }) => {
    server.add(String(req.sessionId), Date.now());
    void (account as unknown as { onUpdate: (b: unknown) => Promise<void> }).onUpdate({ t: "new-session" });
    await sleep(900);
    return { type: "success", sessionId: req.sessionId };
  };
  const id = await account.spawn({ machineId: "m", agent: "claude", backend: "kubernetes", directory: "/workspace/x" } as never);
  const seen: string[] = [];
  for (let t = 0; t < 45; t++) {
    const s = screen(qc, account, id);
    if (seen.at(-1) !== s) seen.push(s);
    await sleep(100);
  }
  unsub();
  return { seen, final: screen(qc, account, id) };
}

describe("a spawned session stays visible", () => {
  it("goes from starting to the chat when listings are current", async () => {
    const { seen, final } = await spawnAndWatch(0);
    expect(seen).not.toContain("not-found");
    expect(final).toBe("chat");
  }, 15_000);

  it("never reads as not found while listings still lack the new row", async () => {
    // The row is readable at once but listed only after 10 s.
    const { seen, final } = await spawnAndWatch(10_000);
    expect(seen).not.toContain("not-found");
    expect(final).toBe("chat");
  }, 15_000);

  it("keeps the row across a later listing that still lacks it", async () => {
    const { qc, account, server, unsub } = await setup(60_000);
    server.add("linked", Date.now());
    expect(await account.lookupSession("linked")).toBe(true);
    expect(screen(qc, account, "linked")).toBe("chat");
    await qc.refetchQueries({ queryKey: sessionsKey });
    expect(screen(qc, account, "linked")).toBe("chat");
    expect(await account.lookupSession("nope")).toBe(false);
    unsub();
  });
});
