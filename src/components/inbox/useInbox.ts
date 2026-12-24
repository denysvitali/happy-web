import { useMemo } from "react";
import { useAccount } from "@/app/auth";
import { useStore } from "@/app/hooks";
import { useSessionViews } from "@/components/sessions/useSessionViews";
import { inboxBadge } from "@/lib/sync/inbox";

/** Every Inbox message (newest first) with the local triage and what the badge shows. */
export function useInbox() {
  const account = useAccount();
  const states = useStore(account.inbox.states);
  const items = useSessionViews((s) => s.inbox);
  const loading = useSessionViews((s) => !s.loaded);
  const badge = useMemo(() => inboxBadge(items, states), [items, states]);
  return { items, states, badge, loading, triage: account.inbox };
}
