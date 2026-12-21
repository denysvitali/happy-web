// An open session's chat as a render tree, shared by the chat screen and
// the sub-agent page, plus the spacing between transcript rows.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAccount } from "@/app/auth";
import { useNow, useStore } from "@/app/hooks";
import { isHalted } from "@/app/status";
import type { Presence, SessionItem } from "@/lib/sync/account";
import { emptyChat, isAgent, type Block, type ChatView } from "@/lib/sync/chat";
import type { ChatStore } from "@/lib/sync/chatStore";
import type { AgentState } from "@/lib/sync/decode";
import { Store } from "@/lib/sync/store";

export function useChat(session: SessionItem | undefined): ChatStore | null {
  const account = useAccount();
  const [store, setStore] = useState<ChatStore | null>(null);
  const id = session?.id;
  useEffect(() => {
    if (!session) return;
    let release: (() => void) | undefined;
    let cancelled = false;
    void account.openChat(session).then((r) => {
      if (cancelled) return r.release();
      release = r.release;
      setStore(r.store);
    });
    return () => {
      cancelled = true;
      release?.();
      setStore(null);
    };
    // Only re-open when the session id changes, not on every row patch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, id]);
  return store;
}

/** One session's presence, as the map statusOf() reads: other sessions'
 * heartbeats do not re-render the chat. */
export function usePresenceOf(id: string | undefined): ReadonlyMap<string, Presence> {
  const { presence } = useAccount();
  const own = useSyncExternalStore(presence.subscribe, () => (id === undefined ? undefined : presence.get().get(id)));
  return useMemo(() => new Map(id !== undefined && own ? [[id, own]] : []), [id, own]);
}

const EMPTY = new Store(emptyChat);
const NO_REQUESTS: AgentState = {};

export function useChatView(store: ChatStore | null, session: SessionItem | undefined): ChatView | null {
  const state = useStore(store?.state ?? EMPTY);
  const presence = usePresenceOf(session?.id);
  const now = useNow();
  const agentState = session?.agentState;
  // Calls left open by a session that is not working anymore never finish.
  const halted = !!session && isHalted(session, presence, now);
  return useMemo(() => (store && session ? store.viewer.view(state, agentState ?? NO_REQUESTS, halted) : null), [store, session, state, agentState, halted]);
}

/** `value`, but the previous one while `same` says nothing changed: keeps
 * memoized views from re-rendering for an equal list or row. */
export function useKept<T>(value: T, same: (a: T, b: T) => boolean): T {
  const [kept, keep] = useState(value);
  if (kept === value || same(kept, value)) return kept;
  keep(value);
  return value;
}

export const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Session fields that move with every message; the chat's controls show none of them. */
const MOVING: ReadonlySet<string> = new Set<keyof SessionItem>(["updatedAt", "lastSeq", "lastMessage", "latestText"]);

/** Whether the header and the composer would show the same for both rows. */
export function sameControls(a: SessionItem | undefined, b: SessionItem | undefined): boolean {
  if (!a || !b) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof SessionItem>;
  for (const k of keys) if (!MOVING.has(k) && a[k] !== b[k]) return false;
  return true;
}

const TOOLISH = new Set<Block["type"]>(["tool", "steps", "thinking", "permission", "sign-in", "work"]);

const isCard = (b: Block) => b.type === "permission" || b.type === "sign-in" || (b.type === "tool" && (isAgent(b) || b.permission?.status === "pending"));

/** Space above a block, from what precedes it: a speaker change is a new
 * turn, runs of tool rows sit tight, everything else is one block apart. */
export function gapOf(prev: Block | undefined, b: Block): "tight" | "near" | "block" | "turn" | undefined {
  if (!prev) return undefined;
  if (prev.type === "day" || b.type === "day") return "block";
  if ((b.type === "user") !== (prev.type === "user")) return "turn";
  // Cards (sub-agents, attention) need air between them; one-line steps do not.
  if (TOOLISH.has(b.type) && TOOLISH.has(prev.type)) return isCard(b) || isCard(prev) ? "near" : "tight";
  return "block";
}
