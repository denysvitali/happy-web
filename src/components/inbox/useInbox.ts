import { useMemo } from "react";
import { useAccount } from "@/app/auth";
import { useStore } from "@/app/hooks";
import { useSessionViews } from "@/components/sessions/useSessionViews";
import { unreadCount } from "@/lib/sync/inbox";

/** Every Inbox message (newest first) with the local triage and unread count. */
export function useInbox() {
  const account = useAccount();
  const states = useStore(account.inbox.states);
  const items = useSessionViews((s) => s.inbox);
  const loading = useSessionViews((s) => !s.loaded);
  const unread = useMemo(() => unreadCount(items, states), [items, states]);
  return { items, states, unread, loading, triage: account.inbox };
}
