import { X } from "lucide-react";
import { useAccount } from "@/app/auth";
import type { SessionView } from "@/lib/sync/sessionList";
import { IconButton } from "@/ui/IconButton";
import { showUndo } from "@/ui/undoToast";
import { sessionOrder } from "./useSessionViews";

export function DismissAttention({ view }: { view: SessionView }) {
  const { inbox } = useAccount();
  const key = view.attention?.triageKey;
  if (!key) return null;
  const label = view.attention?.messageId ? "Mark Inbox message as done" : "Dismiss question";
  const dismiss = () => {
    sessionOrder.forget(view.id);
    const snapshot = inbox.setDone(key, true);
    showUndo(view.attention?.messageId ? "Inbox message marked as done" : "Question dismissed", () => {
      sessionOrder.forget(view.id);
      inbox.restore(snapshot);
    });
  };
  return <IconButton label={`${label} for ${view.title}`} title={label} icon={<X size={17} />} onClick={dismiss} />;
}
