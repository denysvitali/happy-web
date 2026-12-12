import type { SessionView } from "@/lib/sync/sessionList";

/** In a decision queue, land on the Inbox thread with its suggested replies.
 * Regular session links always open chat. */
export function sessionDestination(id: string, messageId?: string) {
  return messageId
    ? { to: "/inbox/$inboxSession/$inboxMessage" as const, params: { inboxSession: id, inboxMessage: messageId } }
    : { to: "/s/$sessionId" as const, params: { sessionId: id } };
}

export function sessionHref(v: SessionView, followRequest: boolean) {
  return sessionLink(v.id, followRequest ? v.attention?.messageId : undefined);
}

export function sessionLink(sessionId: string, messageId?: string) {
  const id = encodeURIComponent(sessionId);
  return messageId ? `#/inbox/${id}/${encodeURIComponent(messageId)}` : `#/s/${id}`;
}
