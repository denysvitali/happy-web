import { ChevronDown, Ellipsis, GitCompare, Search } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useContext, useMemo, type ReactNode } from "react";
import { useMachines, useNow } from "@/app/hooks";
import { OpenPalette, useCompact } from "@/components/shell/nav";
import { NavButton } from "@/components/shell/NavButton";
import { PodBadge, SessionAvatar } from "@/components/status";
import classes from "@/components/chat/chat.module.css";
import type { SessionItem } from "@/lib/sync/account";
import { canBrowseFiles } from "@/lib/sync/files";
import type { SessionStatus } from "@/lib/sync/decode";
import { deriveViews, metaLine, statusText } from "@/lib/sync/sessionList";
import { IconButton } from "@/ui/IconButton";
import { SessionMenu } from "./SessionMenu";

/** Chat pane header: back (phones), agent, title, and a status · project ·
 * machine line, so a truncated title still says which session this is.
 * `actions` lead the trailing buttons. */
export function SessionHeader({ session, status, onFind, actions }: { session: SessionItem; status: SessionStatus; onFind?: () => void; actions?: ReactNode }) {
  const navigate = useNavigate();
  const openPalette = useContext(OpenPalette);
  const compact = useCompact();
  const machines = useMachines().data;
  const now = useNow();
  const machineMap = useMemo(() => new Map((machines ?? []).map((m) => [m.id, m])), [machines]);
  const v = deriveViews([session], () => status, machineMap, now)[0]!;
  const approval = v.pending > 0 && status !== "archived";
  const meta = metaLine(v);
  return (
    <header className={classes.header}>
      <NavButton />
      <SessionAvatar view={{ ...v, pending: approval ? v.pending : 0 }} agent={v.agent} size={30} />
      <div className={classes.headerMain}>
        {compact && openPalette ? (
          <button type="button" className={classes.switchSession} onClick={openPalette} aria-label={`Switch session, current session: ${v.title}`} aria-haspopup="dialog">
            <span className={classes.headerTitle}>{v.title}</span>
            <ChevronDown size={14} aria-hidden />
          </button>
        ) : <div className={classes.headerTitle} title={v.title}>{v.title}</div>}
        <div className={classes.headerSub}>
          <span className={classes.headerStatus} data-tone={approval ? "approval" : v.pod === "blocked" ? "blocked" : status}>
            {statusText(v)}
          </span>
          {meta && <span className={classes.headerMeta}>{meta}</span>}
        </div>
      </div>
      <div className={classes.headerTrailing}>
        <PodBadge pod={v.pod} />
        {actions}
        {onFind && <IconButton label="Find in session" icon={<Search size={17} />} onClick={onFind} />}
        {canBrowseFiles(session) && (
          <IconButton label="Review Git changes" title="Review Git changes" icon={<GitCompare size={17} />} onClick={() => void navigate({ to: "/s/$sessionId/review", params: { sessionId: session.id } })} />
        )}
        <SessionMenu session={session} target={<IconButton label="Session actions" icon={<Ellipsis size={18} />} />} />
      </div>
    </header>
  );
}

/** Placeholder header while the session loads (or is missing). */
export function SessionHeaderEmpty() {
  return (
    <header className={classes.header}>
      <NavButton />
    </header>
  );
}
