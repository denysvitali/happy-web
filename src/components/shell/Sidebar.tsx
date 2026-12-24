import { Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { CircleUserRound, Inbox, PanelLeftClose, PanelLeftOpen, SquarePen } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import { useMachines, useSessions } from "@/app/hooks";
import { useAccount, useAuth } from "@/app/auth";
import { confirmForget } from "@/components/account/forget";
import { openSettings, openUsage } from "@/components/account/open";
import { BrandMark } from "@/components/brand";
import { openShortcuts } from "@/components/palette/open";
import { useInbox } from "@/components/inbox/useInbox";
import { PaletteHost } from "@/components/palette/PaletteHost";
import { useGlobalShortcuts } from "@/components/palette/shortcuts";
import { useSessionActions } from "@/components/sessions/actions";
import { sessionDestination } from "@/components/sessions/destination";
import { SessionList, type ListNavigation } from "@/components/sessions/SessionList";
import { useReadViews, useSessionViews } from "@/components/sessions/useSessionViews";
import { StatusDot } from "@/components/status";
import { inboxLabel } from "@/lib/sync/inbox";
import { groupViews } from "@/lib/sync/sessionList";
import { IconButton } from "@/ui/IconButton";
import { PresenceDot } from "@/ui/Status";
import { useLink } from "./connection";
import { useCompact } from "./nav";
import { toggleSidebar } from "./sidebarLayout";
import { openSpawnModal } from "./spawn";
import classes from "./shell.module.css";

const SIDEBAR_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘B" : "Ctrl B";

const CONN_LABEL = { online: "Live", connecting: "Connecting", offline: "Offline" } as const;

/** Realtime link ("Offline" only when the browser says so); "Live" collapses to a dot to stay quiet. */
function ConnectionIndicator({ compact = false }: { compact?: boolean }) {
  const conn = useLink(useAccount());
  const tip = conn === "online" ? "Realtime updates connected" : conn === "connecting" ? "Connecting to the server…" : "Offline: reconnecting";
  return (
    <Tooltip label={tip} openDelay={300}>
      <span className={classes.conn} data-state={conn} role="status" aria-label={tip}>
        <StatusDot status={conn} label={CONN_LABEL[conn]} />
        {(!compact || conn !== "online") && <span>{CONN_LABEL[conn]}</span>}
      </span>
    </Tooltip>
  );
}

/** Opens the agent Inbox. */
function InboxButton({ rail = false }: { rail?: boolean }) {
  const { badge } = useInbox();
  const label = inboxLabel(badge);
  return (
    <Tooltip label={label} openDelay={400} position={rail ? "right" : "bottom"}>
      <Link to="/inbox" className={classes.inboxLink} aria-label={label} activeProps={{ "aria-current": "page" }}>
        <Inbox size={19} strokeWidth={1.75} aria-hidden />
        {badge.waiting + badge.news > 0 && <span className={classes.inboxBadge} data-dot={!badge.waiting || undefined}>{badge.waiting > 99 ? "99+" : badge.waiting || null}</span>}
      </Link>
    </Tooltip>
  );
}

/** Folds or unfolds the split-view sidebar. */
function SidebarToggle({ rail }: { rail: boolean }) {
  const label = rail ? "Show sidebar" : "Hide sidebar";
  return (
    <Tooltip label={`${label} (${SIDEBAR_KEY})`} openDelay={400} position={rail ? "right" : "bottom"}>
      <IconButton
        className={classes.barButton}
        label={label}
        aria-expanded={!rail}
        icon={rail ? <PanelLeftOpen size={18} strokeWidth={1.75} /> : <PanelLeftClose size={18} strokeWidth={1.75} />}
        onClick={toggleSidebar}
      />
    </Tooltip>
  );
}

/** The session sidebar; `rail` folds it to a column of icons (split view only). */
export function Sidebar({ rail, hidden, paletteOpen, setPaletteOpen }: { rail: boolean; hidden: boolean; paletteOpen: boolean; setPaletteOpen: (open: boolean) => void }) {
  const account = useAccount();
  const navigate = useNavigate();
  const params: { sessionId?: string; toolId?: string; inboxSession?: string } = useParams({ strict: false });
  const { forget } = useAuth();
  const list = useRef<ListNavigation>(null);
  // Nothing here follows the sessions themselves: this renders the whole bar.
  // These two hooks also run the queries that feed the live list, so they must
  // stay mounted here; useSessionViews only reads what they load.
  const { error, refetch } = useSessions();
  const { isSuccess: machinesListed } = useMachines();
  const readViews = useReadViews();
  const machineCount = useSessionViews((s) => s.machines.length);
  const machinesLoaded = useSessionViews((s) => s.machinesLoaded) && machinesListed;
  const canSpawn = useSessionViews((s) => s.onlineMachines.length > 0);
  const sessionActions = useSessionActions();

  const open = useCallback((id: string, messageId?: string) => void navigate(sessionDestination(id, messageId)), [navigate]);
  const recap = useCallback(() => {
    if (!readViews().loaded) return void notifications.show({ message: "Your sessions are still loading. Try again in a moment." });
    void import("@/components/sessions/RecapSheet").then((m) =>
      m.openRecap({
        views: readViews().views,
        onOpen: open,
        onArchive: (list) => sessionActions.archiveMany(list.map((v) => v.item)),
      }),
    );
  }, [readViews, open, sessionActions]);
  const showPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);
  const retry = useCallback(() => void refetch(), [refetch]);
  const spawn = useCallback((machineId?: string) => openSpawnModal(account, readViews().onlineMachines, open, machineId), [account, readViews, open]);
  const compose = useCallback(() => spawn(), [spawn]);
  const compact = useCompact();
  const demo = useCallback(() => void navigate({ to: "/components-demo" }), [navigate]);
  const settings = useCallback(() => openSettings({ account, onDemo: demo, onShortcuts: openShortcuts, onForget: () => confirmForget(forget) }), [account, demo, forget]);
  const usage = () => openUsage(account);

  const step = (delta: number) => {
    if (list.current) return list.current.step(delta);
    // Folded rail has no list. Compute the fallback order only on demand.
    const g = groupViews(readViews().views);
    const order = [...g.attention, ...g.active, ...g.recent].map((e) => e.view.id);
    if (order.length === 0) return;
    const at = params.sessionId ? order.indexOf(params.sessionId) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : order.length - 1) : at + delta;
    const id = order[next];
    if (id) open(id);
  };

  useGlobalShortcuts({
    paletteOpen,
    palette: () => setPaletteOpen(!paletteOpen),
    search: () => {
      if (!list.current || hidden) setPaletteOpen(true);
      else list.current.search();
    },
    help: openShortcuts,
    newSession: canSpawn ? () => spawn() : undefined,
    home: () => void navigate({ to: "/" }),
    inbox: () => void navigate({ to: "/inbox" }),
    sidebar: toggleSidebar,
    prev: () => step(-1),
    next: () => step(1),
    back: () => {
      if (params.sessionId && params.toolId) void navigate({ to: "/s/$sessionId", params: { sessionId: params.sessionId } });
      else if (params.sessionId) void navigate({ to: "/" });
    },
  });

  const host = (
    <PaletteHost
      opened={paletteOpen}
      onClose={() => setPaletteOpen(false)}
      activeId={params.sessionId}
      onOpenSession={open}
      onNewSession={spawn}
      onSettings={settings}
      onUsage={usage}
      onInbox={() => void navigate({ to: "/inbox" })}
      onRecap={recap}
      onShortcuts={openShortcuts}
      onDemo={demo}
      onForget={() => confirmForget(forget)}
    />
  );

  // The list lays these out (they scroll with it on phones) and is memoized.
  const title = useMemo(() => (
    <>
      <Link to="/" className={classes.brand} aria-label="Happy overview">
        <BrandMark size={22} />
        <span className={classes.wordmark}>Happy</span>
      </Link>
      <ConnectionIndicator compact />
      <div className={classes.spacer} />
    </>
  ), []);
  const actions = useMemo(() => (
    <>
      {!compact && <SidebarToggle rail={false} />}
      {!compact && <InboxButton />}
      <IconButton className={classes.barButton} label="Account and settings" icon={<CircleUserRound size={19} strokeWidth={1.75} />} onClick={settings} />
      {!compact && (
        <Tooltip label={canSpawn ? "New session" : "No machine is online"} openDelay={400}>
          <IconButton className={classes.barButton} data-compose label="New session" icon={<SquarePen size={17} strokeWidth={1.9} />} onClick={compose} disabled={!canSpawn} />
        </Tooltip>
      )}
    </>
  ), [compact, canSpawn, compose, settings]);

  if (rail)
    return (
      <div className={classes.rail}>
        <SidebarToggle rail />
        <Tooltip label={canSpawn ? "New session" : "No machine is online"} openDelay={400} position="right">
          <IconButton className={classes.barButton} label="New session" icon={<SquarePen size={17} strokeWidth={1.9} />} onClick={() => spawn()} disabled={!canSpawn} />
        </Tooltip>
        <InboxButton rail />
        <div className={classes.spacer} />
        <ConnectionIndicator compact />
        <Tooltip label="Account and settings" openDelay={400} position="right">
          <IconButton className={classes.barButton} label="Account and settings" icon={<CircleUserRound size={19} strokeWidth={1.75} />} onClick={settings} />
        </Tooltip>
        {host}
      </div>
    );

  return (
    <>
      <SessionList ref={list} error={error} activeId={params.sessionId ?? params.inboxSession} onOpen={open} onPalette={showPalette} onRetry={retry} title={title} actions={actions} onNew={canSpawn ? compose : undefined} />

      {host}

      {/* Only worth the space when it explains a disabled compose button. */}
      {machinesLoaded && !canSpawn && (
        <div className={classes.footer} role="status">
          <PresenceDot online={false} />
          {machineCount === 0 ? "No machines linked" : `No machine online · ${machineCount} offline`}
        </div>
      )}
    </>
  );
}
