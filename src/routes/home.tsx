import { Button } from "@mantine/core";
import { Link, useNavigate } from "@tanstack/react-router";
import { Activity, ArrowRight, CircleCheck, CircleHelp, GitCompare, History, Laptop, Mail, MessageCircle, OctagonPause, Plus, RefreshCw, ShieldQuestion, WifiOff } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useAccount } from "@/app/auth";
import { useNow, useSessions } from "@/app/hooks";
import { sessionHref } from "@/components/sessions/destination";
import { DismissAttention } from "@/components/sessions/DismissAttention";
import { FirstSession } from "@/components/sessions/FirstSession";
import { useLiveView, useReadViews, useSessionViews } from "@/components/sessions/useSessionViews";
import { openSpawnModal } from "@/components/shell/spawn";
import { PodBadge, SessionAvatar, UnreadBadge } from "@/components/status";
import { isBusy } from "@/lib/sync/decode";
import { canBrowseFiles } from "@/lib/sync/files";
import { byRank, dominantAgent, metaLine, statusText, type SessionView } from "@/lib/sync/sessionList";
import { sessionTodos } from "@/lib/sync/todos";
import { Callout } from "@/ui/Callout";
import { EmptyState } from "@/ui/EmptyState";
import { CardSkeleton, StatSkeleton } from "@/ui/Skeleton";
import { Tick } from "@/ui/Tick";
import classes from "./home.module.css";

function greeting(now: number): string {
  const h = new Date(now).getHours();
  return h < 5 ? "Working late" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/** Made on first use: Intl is slow to build, and this file loads next to the session list. */
let dateFormat: Intl.DateTimeFormat | undefined;
function today(now: number): string {
  dateFormat ??= new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
  return dateFormat.format(now);
}

const filters = {
  attention: { label: "Needs you", icon: CircleHelp, empty: "Nothing needs your attention" },
  active: { label: "Active", icon: Activity, empty: "Nothing running right now" },
  unread: { label: "Unread", icon: Mail, empty: "All caught up" },
  offline: { label: "Offline", icon: History, empty: "No offline sessions" },
};
type Filter = keyof typeof filters;
const requests = {
  approval: { icon: ShieldQuestion, label: "Approval" },
  question: { icon: MessageCircle, label: "Question" },
  blocked: { icon: OctagonPause, label: "Blocked" },
};

const SessionCard = memo(function SessionCard({ view, badgeAgent }: { view: SessionView; badgeAgent: boolean }) {
  const v = useLiveView(view);
  const ask = v.attention;
  const kind = ask && requests[ask.kind];
  const tasks = sessionTodos(v.item.meta.todos);
  const review = canBrowseFiles(v.item) && (v.gitDirty > 0 || v.gitAhead > 0);
  const summary = ask?.text || v.statusLine;
  const sub = metaLine(v);
  return (
    <article className={classes.card} data-kind={ask?.kind}>
      <a className={classes.primary} href={sessionHref(v, true)}>
        <div className={classes.cardHead}>
          <SessionAvatar view={v} agent={badgeAgent ? v.agent : undefined} size={34} />
          <div className={classes.cardText}>
            <div className={classes.cardTitle} title={v.title}>{v.title}</div>
            {sub && <div className={classes.cardSub} title={sub}>{sub}</div>}
          </div>
          {v.unread && <span aria-label={`${v.unread} unread`} role="img"><UnreadBadge label={v.unread} /></span>}
        </div>
        {summary && <div className={classes.summary} title={summary}>{summary}</div>}
        <div className={classes.cardFooter}>
          {kind ? (
            <span className={classes.kind}><kind.icon size={14} />{kind.label}</span>
          ) : <span data-status={v.status}>{statusText(v)}</span>}
          {v.ago && <span className={classes.ago}>{v.ago}</span>}
          <PodBadge pod={v.pod} />
          {ask && <span className={classes.action}>{ask.kind === "approval" ? "Review" : "Reply"} <ArrowRight size={14} /></span>}
        </div>
      </a>
      {(tasks || review || ask?.triageKey) && (
        <div className={classes.extras}>
          {ask?.triageKey && <DismissAttention view={v} />}
          {tasks && (
            <span className={classes.progress}>
              <progress value={tasks.done} max={tasks.total} aria-label="Tasks complete" />
              {tasks.done}/{tasks.total} tasks
            </span>
          )}
          {review && (
            <Link to="/s/$sessionId/review" params={{ sessionId: v.id }} className={classes.review} title="Review Git changes">
              <GitCompare size={14} />{[v.gitDirty ? `${v.gitDirty} changed` : "", v.gitAhead ? `${v.gitAhead} unpushed` : ""].filter(Boolean).join(" · ")}
            </Link>
          )}
        </div>
      )}
    </article>
  );
});

const ActivityRow = memo(function ActivityRow({ view, badgeAgent }: { view: SessionView; badgeAgent: boolean }) {
  const v = useLiveView(view);
  const sub = v.statusLine || metaLine(v);
  return (
    <Link to="/s/$sessionId" params={{ sessionId: v.id }} className={classes.activityRow}>
      <SessionAvatar view={v} agent={badgeAgent ? v.agent : undefined} size={30} />
      <div className={classes.cardText}>
        <div className={classes.cardTitle}>{v.title}</div>
        {sub && <div className={classes.cardSub}>{sub}</div>}
      </div>
      <UnreadBadge label={v.unread} />
      <PodBadge pod={v.pod} />
      <span className={classes.ago}>{v.status === "archived" ? "Archived" : v.ago}</span>
    </Link>
  );
});

/** Keep the overview live even while the pointer is holding the sidebar order. */
function overview(views: readonly SessionView[]) {
  const queues: Record<Filter | "recent", SessionView[]> = { attention: [], active: [], offline: [], unread: [], recent: [] };
  for (const v of views) {
    if (v.item.archived) {
      queues.recent.push(v);
      continue;
    }
    if (v.unread) queues.unread.push(v);
    if (v.attention) queues.attention.push(v);
    else if (v.status === "idle") {
      queues.offline.push(v);
      queues.recent.push(v);
    } else queues.active.push(v);
  }
  queues.attention.sort(byRank);
  queues.active.sort((a, b) => Number(isBusy(b.status)) - Number(isBusy(a.status)) || byRank(a, b));
  queues.recent.sort(byRank);
  queues.unread.sort(byRank);
  queues.offline.sort(byRank);
  return queues;
}

/** Desktop overview. On phones the session list is home. */
export function HomeScreen() {
  const account = useAccount();
  const navigate = useNavigate();
  const sessions = useSessions();
  const now = useNow();
  const loaded = useSessionViews((s) => s.loaded);
  // The arrangement only; each card follows its own session.
  const views = useSessionViews((s) => s.layout);
  const machineCount = useSessionViews((s) => s.machines.length);
  const machinesLoaded = useSessionViews((s) => s.machinesLoaded);
  const online = useSessionViews((s) => s.onlineMachines.length);
  const readViews = useReadViews();
  const [filter, setFilter] = useState<Filter | null>(null);
  const [limit, setLimit] = useState(24);
  const queues = useMemo(() => overview(views), [views]);
  const usual = useMemo(() => dominantAgent(views), [views]);
  const canSpawn = online > 0;
  const spawn = () => openSpawnModal(account, readViews().onlineMachines, (id) => void navigate({ to: "/s/$sessionId", params: { sessionId: id } }));
  const empty = loaded && !sessions.isError && views.length === 0;
  const select = (key: Filter | null) => {
    setFilter(key === filter ? null : key);
    setLimit(24);
  };
  const sections: (Filter | "recent")[] = filter ? [filter] : ["attention", "active", "recent"];
  return (
    <div className={classes.page}>
      <div className={classes.inner}>
        <header className={classes.hero}>
          <div>
            <div className={classes.eyebrow}>{today(now)}</div>
            <h1 className={classes.title}>{greeting(now)}</h1>
          </div>
          <div className={classes.heroAction}>
            {machinesLoaded && <span className={classes.machines}><Laptop size={15} />{online} of {machineCount} online</span>}
            <Button radius="xl" leftSection={<Plus size={16} strokeWidth={2.25} />} onClick={spawn} disabled={!canSpawn}>New session</Button>
          </div>
        </header>

        {!loaded && !sessions.isError && (
          <>
            <div className={classes.stats} aria-busy="true">
              {[0, 1, 2, 3].map((i) => <StatSkeleton key={i} />)}
            </div>
            <div className={classes.cards}>
              {[0, 1].map((i) => <CardSkeleton key={i} />)}
            </div>
          </>
        )}
        {sessions.isError && (
          <div className={classes.stateCard}>
            {sessions.data ? (
              <Callout tone="warning" title="Couldn't refresh sessions" action={<Button variant="light" onClick={() => void sessions.refetch()}>Retry</Button>}>
                Showing what we last loaded.
              </Callout>
            ) : (
              <EmptyState
                tone="red" icon={<WifiOff />} title="Couldn't load your sessions" message="The server didn't answer. Check your connection and try again."
                action={<Button variant="light" leftSection={<RefreshCw size={14} />} loading={sessions.isFetching} onClick={() => void sessions.refetch()}>Retry</Button>}
              />
            )}
          </div>
        )}
        {empty && <div className={classes.stateCard}><FirstSession /></div>}
        {views.length > 0 && (
          <div className={classes.stats} role="group" aria-label="Filter overview">
            {(Object.keys(filters) as Filter[]).map((key) => {
              const { label, icon: Icon } = filters[key];
              return (
                <button type="button" key={key} data-key={key} aria-pressed={filter === key} onClick={() => select(key)}>
                  <span className={classes.statIcon}><Icon size={17} strokeWidth={2} /></span>
                  {label}
                  <strong><Tick value={queues[key].length} /></strong>
                </button>
              );
            })}
          </div>
        )}
        {views.length > 0 && sections.map((key) => {
          const list = queues[key];
          if (!filter && list.length === 0) return null;
          const shown = list.slice(0, filter ? limit : key === "recent" ? 8 : 12);
          const rows = key === "recent" || key === "offline";
          return (
            <section key={key}>
              <div className={classes.sectionHead}>
                <h2>{key === "recent" ? "Recent" : filters[key].label}</h2>
                {filter && <button type="button" onClick={() => select(null)}>Show all sessions</button>}
                {!filter && key !== "recent" && shown.length < list.length && (
                  <button type="button" onClick={() => select(key)}>View all {list.length}</button>
                )}
              </div>
              {key !== "recent" && !shown.length && (
                <EmptyState tone="green" icon={<CircleCheck />} title={filters[key].empty} />
              )}
              <div className={rows ? classes.activity : classes.cards}>
                {shown.map((v) => {
                  const Card = rows ? ActivityRow : SessionCard;
                  return <Card key={v.id} view={v} badgeAgent={usual !== undefined && v.agent !== usual} />;
                })}
              </div>
              {filter && list.length > limit && (
                <Button className={classes.more} variant="light" onClick={() => setLimit(limit + 24)}>Show more</Button>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
