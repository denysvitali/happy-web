import { Button, Skeleton } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { ImageSession } from "@/components/chat/tools/agent-session";
import { ProjectSwatch } from "@/components/status";
import type { Account } from "@/lib/sync/account";
import type { HomeEvent } from "@/lib/sync/home";
import { INBOX_KIND_LABEL, sessionInbox } from "@/lib/sync/inbox";
import { agentLabel, projectName, type SessionView } from "@/lib/sync/sessionList";
import { sessionTodos } from "@/lib/sync/todos";
import { SheetBody, SheetFooter } from "@/ui/Sheet";
import { HomeReply } from "./HomeReply";
import { useSendingReply } from "./useHomeReply";
import classes from "./homePreview.module.css";

const Markdown = lazy(() => import("@/components/chat/markdown").then(({ Markdown }) => ({ default: Markdown })));

function Excerpt({ text, limit = 420, replyKey }: { text: string; limit?: number; replyKey?: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > limit;
  const visible = long && !expanded ? `${text.slice(0, limit).trimEnd()}…` : text;
  return (
    <div className={classes.excerpt}>
      {replyKey ? <Suspense fallback={visible}><Markdown text={visible} replyKey={replyKey} /></Suspense> : visible}
      {long && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function Context({ view, event, account }: { view: SessionView; event: HomeEvent; account: Account }) {
  const { item, gitDirty, gitAhead } = view;
  const inbox = event.messageId && sessionInbox(item).find((i) => i.message.id === event.messageId)?.message;
  const turn = item.meta.lastTurn;
  const latest = item.latestText;
  // Keep decrypted context only while this preview is mounted. A missing
  // message or an offline device should never block the rest of the sheet.
  const { data: previous, isFetching } = useQuery({
    queryKey: ["home-request", view.id, item.lastSeq],
    queryFn: async () => (await account.lastUserRequest(item)) ?? null,
    enabled: !item.undecryptable && !!(item.lastSeq || latest?.mine),
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const request = previous?.trim();
  const result = latest && !latest.mine && latest.at > (turn?.updatedAt ?? 0) ? latest.text : turn?.text;
  const replyKey = `home:${item.lastSeq}`;
  const todos = sessionTodos(item.meta.todos);

  // Only a turn-based question may use the full last turn in place of its
  // truncated preview. An Inbox event can refer to a different question.
  const question = !inbox && !view.pending && !event.flag && view.waitingQuestion && turn?.endedWithQuestion;
  let title = event.group === "working" || event.group === "online" ? "Status" : "Latest update";
  let text = event.text;
  if (inbox) {
    title = INBOX_KIND_LABEL[inbox.kind];
    text = inbox.subject;
  } else if (view.pending) {
    title = view.attention?.kind === "approval" ? "Approval requested" : "Question";
    text = view.attention?.text || event.text;
  } else if (question) {
    title = "Question";
    text = turn.text || event.text;
  } else if (event.flag) {
    title = event.flag;
  }
  if (request && latest?.mine) {
    if (event.group === "working" && text.trim() === request) text = "Thinking";
    if (event.group === "online" && text === `You: ${latest.text}`) text = "Online";
    if (event.flag === "Check status" && text.endsWith(` · You: ${latest.text}`)) {
      text = text.slice(0, -` · You: ${latest.text}`.length);
    }
  }
  const changes = [
    gitDirty > 0 && `${gitDirty} uncommitted ${gitDirty === 1 ? "file" : "files"}`,
    gitAhead > 0 && `${gitAhead} unpushed ${gitAhead === 1 ? "commit" : "commits"}`,
  ].filter(Boolean).join(" · ");

  return (
    <div className={classes.context}>
      <div>
        <div className={classes.meta}>
          <ProjectSwatch project={view.project} />
          {projectName(view.project)} · {agentLabel(view.agent)} · {view.ago}
        </div>
        <h3 className={classes.title}>{view.title}</h3>
      </div>
      <div className={classes.card}>
        {isFetching && !previous && (
          <section aria-label="Loading your last request">
            <Skeleton height={14} width="35%" mb={10} />
            <Skeleton height={36} />
          </section>
        )}
        {request && text !== request && (
          <section>
            <h4>Your last request</h4>
            <Excerpt text={request} limit={160} />
          </section>
        )}
        <section>
          <h4 data-alert={event.flag ? true : undefined}>{title}</h4>
          <Excerpt text={text} replyKey={!view.pending && !inbox && !event.flag && !latest?.mine ? replyKey : undefined} />
          {inbox && inbox.body && inbox.body !== text && <Excerpt text={inbox.body} replyKey={event.key} />}
        </section>
        {result && !inbox && !question && result !== text && result !== todos?.current && (
          <section>
            <h4>Last agent update</h4>
            <Excerpt text={result} limit={200} replyKey={replyKey} />
          </section>
        )}
        {todos && (
          <section>
            <h4>Tasks · {todos.done} of {todos.total} complete</h4>
            <progress aria-label="Completed tasks" value={todos.done} max={todos.total} />
            {todos.current && todos.current !== text && <Excerpt text={todos.current} limit={160} />}
          </section>
        )}
      </div>
      {changes && <div className={classes.meta}>{changes}</div>}
    </div>
  );
}

interface PreviewProps {
  view: SessionView;
  event: HomeEvent;
  account: Account;
  close: () => void;
  onOpen: () => void;
  onDone?: () => void;
}

export function HomePreview({ view, event, account, close, onOpen, onDone }: PreviewProps) {
  const sending = useSendingReply(event.key);
  return (
    <>
      <SheetBody>
        <ImageSession value={{ account, session: view.item }}>
          <Context view={view} event={event} account={account} />
        </ImageSession>
        <HomeReply account={account} view={view} event={event} onSent={close} />
      </SheetBody>
      <SheetFooter>
        {onDone && (
          <Button disabled={sending} variant="default" leftSection={<Check size={16} />} onClick={() => { close(); onDone(); }}>
            Done
          </Button>
        )}
        <Button disabled={sending} rightSection={<ArrowUpRight size={16} />} onClick={() => { close(); onOpen(); }}>
          {event.messageId ? "Open Inbox" : "Open chat"}
        </Button>
      </SheetFooter>
    </>
  );
}
