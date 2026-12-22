import { Menu } from "@mantine/core";
import { Check, Clock3, RotateCcw } from "lucide-react";
import { useAccount } from "@/app/auth";
import { ProjectSwatch } from "@/components/status";
import type { HomeEvent } from "@/lib/sync/home";
import { projectName, type SessionView } from "@/lib/sync/sessionList";
import { IconButton } from "@/ui/IconButton";
import { OnDemandMenu } from "@/ui/OnDemandMenu";
import { showUndo } from "@/ui/undoToast";
import { openSheet } from "@/ui/Sheet";
import { useSendingReply } from "./useHomeReply";
import { sessionLink } from "./destination";
import { sessionOrder } from "./useSessionViews";
import classes from "./home.module.css";

export const HOME_ROW_HEIGHT = 104;

const requestLabel = { question: "Question", approval: "Approval", blocked: "Blocked" };

function tomorrow() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return date.setHours(9, 0, 0, 0);
}

const when = (time: number) => new Date(time).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

export function HomeRow({ view, event, active, onOpen }: { view: SessionView; event: HomeEvent; active: boolean; onOpen: () => void }) {
  const account = useAccount();
  const { inbox } = account;
  const { key, group, until } = event;
  const sending = useSendingReply(key);
  const restore = group === "done" || group === "later";
  const canFinish = !!key && !view.pending && !restore;
  const update = (time?: number) => {
    sessionOrder.forget(view.id);
    const snapshot = time || until ? inbox.setLater(key, time) : inbox.setDone(key, !restore);
    showUndo(time ? `Back ${when(time)}` : restore ? "Returned to Home" : "Marked as done", () => {
      sessionOrder.forget(view.id);
      inbox.restore(snapshot);
    });
  };
  const preview = () =>
    void import("./HomePreview").then(({ HomePreview }) =>
      openSheet({
        title: "Session preview",
        children: (close) => (
          <HomePreview view={view} event={event} account={account} close={close} onOpen={onOpen} onDone={canFinish ? () => update() : undefined} />
        ),
      }),
    );
  const kind = event.flag ?? (event.requestKind && requestLabel[event.requestKind]);
  const previewText = event.requestKind ? event.text.replace(/^(Waiting on you|Blocked): /, "") : event.text;
  return (
    <div className={classes.card} data-active={active || undefined}>
      <a
        className={classes.link}
        href={sessionLink(view.id, event.messageId)}
        aria-current={active ? "page" : undefined}
        aria-haspopup="dialog"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          preview();
        }}
      >
        <span className={classes.meta}>
          <ProjectSwatch project={view.project} />
          <span>{projectName(view.project)}</span>
          {kind && <strong data-error={!!event.flag || kind === "Blocked" || undefined}>{kind}</strong>}
          <time>{until ? when(until) : view.ago}</time>
        </span>
        <span className={classes.title}>{view.title}</span>
        <span className={classes.preview}>{previewText}</span>
      </a>
      {key && (
        <div className={classes.actions}>
          {restore ? (
            <IconButton disabled={sending} label={`Return ${view.title} to Home`} title="Return to Home" icon={<RotateCcw size={18} />} onClick={() => update()} />
          ) : (
            <>
              {canFinish && <IconButton disabled={sending} label={`Done with ${view.title}`} title="Done" tone="accent" icon={<Check size={20} />} onClick={() => update()} />}
              <OnDemandMenu
                position="bottom-end"
                width={200}
                shadow="md"
                target={<IconButton disabled={sending} label={`Later for ${view.title}`} title="Later" icon={<Clock3 size={17} />} />}
              >
                <Menu.Label>Return to Home</Menu.Label>
                <Menu.Item onClick={() => update(Date.now() + 3600000)}>In an hour</Menu.Item>
                <Menu.Item onClick={() => update(Date.now() + 4 * 3600000)}>In four hours</Menu.Item>
                <Menu.Item onClick={() => update(tomorrow())}>Tomorrow at 9 AM</Menu.Item>
              </OnDemandMenu>
            </>
          )}
        </div>
      )}
    </div>
  );
}
