import { notifications } from "@mantine/notifications";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getDraft, setDraft } from "@/components/chat/draft";
import { statusOf } from "@/app/status";
import { sessionsKey, type Account, type SessionItem } from "@/lib/sync/account";
import { currentEvent, type HomeEvent } from "@/lib/sync/home";
import { replyText, sessionInbox } from "@/lib/sync/inbox";
import { deriveViews, type SessionView } from "@/lib/sync/sessionList";
import { sessionOrder } from "./useSessionViews";

export interface ReplyProps {
  account: Account;
  view: SessionView;
  event: HomeEvent;
  onSent: () => void;
}

function canReply(view: SessionView, event: HomeEvent) {
  return !!event.key && !event.flag && event.group !== "done" && !view.pending &&
    !view.item.archived && !view.item.undecryptable && view.pod !== "failed" && view.item.lifecycle !== "errored" && view.item.meta.lifecycleState !== "errored";
}

// A preview is a snapshot. Validate it against the current session at send
// time in case another device answered or a different event took its place.
function replyTarget(account: Account, item: SessionItem | undefined, event: HomeEvent) {
  if (!item) return;
  const now = Date.now();
  const states = account.inbox.states.get();
  const state = states.get(event.key);
  if (state?.done || state?.repliedAt) return;
  const [current] = deriveViews([item], (s) => statusOf(s, account.presence.get(), now), new Map(), now, account.unread.labels.get(), undefined, states);
  if (!current) return;
  const latest = currentEvent(current, states, now, new Set());
  if (latest && canReply(current, latest) && latest.key === event.key && latest.text === event.text && latest.messageId === event.messageId) return item;
}

const replyKey = (key: string) => ["home-reply", key];

export function useSendingReply(key: string) {
  return useIsMutating({ mutationKey: replyKey(key) }) > 0;
}

export function useHomeReply({ account, view, event, onSent }: ReplyProps) {
  // Closing a preview to check another task shouldn't discard a half-written
  // reply. Keep it in memory per event, separate from the full chat draft.
  const draftKey = `home-reply:${event.key}`;
  const [draft, setText] = useState(() => getDraft(draftKey));
  const edit = (text: string) => {
    setText(text);
    setDraft(draftKey, text);
  };
  const client = useQueryClient();
  const mutationKey = replyKey(event.key);
  const sending = useSendingReply(event.key);
  const message = event.messageId ? sessionInbox(view.item).find((i) => i.key === event.key)?.message : undefined;
  const send = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: async (reply: string) => {
      const sessions = client.getQueryData<SessionItem[]>(sessionsKey);
      const target = replyTarget(account, sessions?.find((s) => s.id === view.id), event);
      if (!target) {
        throw new Error("This update has changed. Open it again before replying.");
      }
      await account.sendText(target, message ? replyText(message, reply) : reply);
      if (getDraft(draftKey).trim() === reply) setDraft(draftKey, "");
      sessionOrder.forget(view.id);
      if (message) account.inbox.recordReply(event.key, reply);
      if (!message || message.kind === "goal_reached") account.inbox.setDone(event.key, true);
    },
    onSuccess() {
      notifications.show({ message: `Reply sent to ${view.title}`, autoClose: 2500 });
      onSent();
    },
    onError(error) {
      notifications.show({ color: "red", title: "Couldn't send reply", message: error.message });
    },
  });

  if (!canReply(view, event) || (event.messageId && !message)) return null;
  const submit = () => {
    const reply = draft.trim();
    if (!reply || send.isSuccess || client.isMutating({ mutationKey })) return;
    send.mutate(reply);
  };
  const busy = sending || send.isSuccess;

  return { message, draft, edit, submit, busy };
}
