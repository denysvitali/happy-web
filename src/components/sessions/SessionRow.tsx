import { isBusy, STATUS_LABEL } from "@/lib/sync/decode";
import { Archive, Check } from "lucide-react";
import { memo, useState } from "react";
import { AttentionBadge, PodBadge, SessionAvatar, UnreadBadge } from "@/components/status";
import { fleetState, memberLabel, unnamed } from "@/lib/sync/fleet";
import { metaLine, type SessionView } from "@/lib/sync/sessionList";
import { SwipeAction } from "@/ui/SwipeAction";
import { useSessionActions } from "./actions";
import { DismissAttention } from "./DismissAttention";
import { FleetMark } from "./FleetStrip";
import { sessionHref } from "./destination";
import { useLiveView } from "./useSessionViews";
import { SessionMenu } from "./SessionMenu";
import classes from "./sessions.module.css";
import type { TouchPress } from "./touchDrag";

/** Virtualizer slot heights (px); phones get taller, inset-grouped rows. */
export const ROW_HEIGHT = 56;
export const HEADER_HEIGHT = 34;
export const ROW_HEIGHT_COMPACT = 60;
export const HEADER_HEIGHT_COMPACT = 40;

/** One-line rows: the members of a fleet. */
export const SLIM_HEIGHT = 32;
export const SLIM_HEIGHT_COMPACT = 44;

interface Props {
  view: SessionView;
  depth: number;
  /** Listed under its project's header: the meta line shows the branch instead. */
  inProject?: boolean;
  /** Listed under the parent that started it: a state mark for an avatar, one line if `slim`. */
  member?: boolean | undefined;
  slim?: boolean | undefined;
  /** Its title is no help (shared with siblings): lead with what it last said. */
  vague?: boolean | undefined;
  /** Shown away from its parent (a queue): names the fleet it belongs to. */
  parentTitle?: string | undefined;
  /** Archives the row's closed fleet; false if it has none. */
  onArchive?: (id: string) => boolean;
  /** Badge the agent on the avatar (it differs from the usual one). */
  badgeAgent?: boolean;
  active: boolean;
  followRequest: boolean;
  cursor: boolean;
  /** Position within its group, for the phone's rounded group card. */
  first?: boolean;
  last?: boolean;
  /** Multi-selection and filing (see SessionList). */
  select?: RowSelect | undefined;
  selecting?: boolean;
  selected?: boolean;
}

/** Stable callbacks from the list: selection and dragging onto folders. */
export interface RowSelect {
  /** "range" extends from the last toggled row (Shift-click). */
  toggle(id: string, how: "toggle" | "range"): void;
  /** Touch long-press: selects the row; dragging on moves the selection onto a folder. */
  press: TouchPress;
  /** Undefined without a fine pointer (touch uses `press`). */
  dragStart?: ((id: string, e: React.DragEvent) => void) | undefined;
  dragEnd(): void;
}

const noop = () => {};

/** Follows its own session (see useLiveView), so the list around it need not re-render. */
export const SessionRow = memo(function SessionRow({ view, depth, inProject, member, slim, vague, parentTitle, onArchive, badgeAgent, active, followRequest, cursor, first, last, select, selecting, selected }: Props) {
  const v = useLiveView(view);
  const [menu, setMenu] = useState(false);
  const actions = useSessionActions();
  const meta = metaLine(v, { inProject });
  const subline = v.statusLine || meta;
  // Blocked on an approval is not busy, whatever the ephemeral says.
  const busy = isBusy(v.status) && !v.attention;
  const label = memberLabel(v, !!vague);
  // In a queue a nameless member goes by its parent's title.
  const adopted = parentTitle !== undefined && unnamed(v);
  const title = adopted ? parentTitle : member ? label.name : v.title;
  return (
    <div
      className={classes.row}
      data-member={member || undefined}
      data-slim={slim || undefined}
      data-active={active || undefined}
      data-cursor={cursor || undefined}
      data-menu={menu || undefined}
      data-status={v.status}
      data-attention={v.attention?.kind}
      data-child={depth > 0 || undefined}
      data-first={first || undefined}
      data-last={last || undefined}
      data-unread={v.unread ? true : undefined}
      data-selecting={selecting || undefined}
      data-selected={selected || undefined}
      style={depth > 0 ? ({ "--depth": depth } as React.CSSProperties) : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!selecting) setMenu(true);
      }}
    >
      {/* Touch: swipe left to archive (stopping it first if it is live). */}
      <SwipeAction className={classes.swipe} label="Archive" icon={<Archive size={18} />} disabled={v.item.archived || selecting} onCommit={() => onArchive?.(v.id) || actions.swipeArchive(v.item)}>
        <a
          className={classes.rowLink}
          href={sessionHref(v, followRequest)}
          aria-current={active ? "page" : undefined}
          aria-label={`${followRequest && v.attention?.messageId ? "Reply in Inbox: " : ""}${v.title}, ${v.pod === "blocked" ? "Start blocked" : STATUS_LABEL[v.status]}${v.attention ? `, ${v.statusLine}` : ""}${v.unread ? `, ${v.unread} unread` : ""}${selected ? ", selected" : ""}`}
          // Cmd/Ctrl-click selects (like a file manager); Shift-click selects a range.
          onClick={(e) => {
            if (!select || !(selecting || e.metaKey || e.ctrlKey || e.shiftKey)) return;
            e.preventDefault();
            select.toggle(v.id, e.shiftKey ? "range" : "toggle");
          }}
          onPointerDown={select ? (e) => select.press(v.id, e, noop) : undefined}
          draggable={select?.dragStart ? true : undefined}
          onDragStart={select?.dragStart ? (e) => select.dragStart!(v.id, e) : undefined}
          onDragEnd={select?.dragStart ? select.dragEnd : undefined}
        >
          {selecting ? (
            <span className={classes.check} data-checked={selected || undefined} aria-hidden>
              {selected && <Check size={15} strokeWidth={3} />}
            </span>
          ) : member ? (
            <FleetMark state={fleetState(v)} />
          ) : (
            <SessionAvatar view={v} agent={badgeAgent ? v.agent : undefined} />
          )}
          {slim ? (
            <span className={classes.slimBody}>
              <span className={classes.slimText}>
                <span className={classes.rowTitle}>{label.name}</span>
                <span className={classes.slimDetail}>{label.detail}</span>
              </span>
              {v.pod === "blocked" && <PodBadge pod={v.pod} />}
              <UnreadBadge label={v.unread} />
              <span className={classes.rowAgo} data-live={busy || undefined}>{busy ? "" : v.ago}</span>
            </span>
          ) : (
            <span className={classes.rowBody}>
              <span className={classes.rowTop}>
                <span className={classes.rowTitle}>{title}</span>
                <span className={classes.rowAgo} data-live={busy || undefined}>
                  {busy ? v.status : v.ago}
                </span>
              </span>
              <span className={classes.rowBottom}>
                {parentTitle && !adopted && <span className={classes.rowFleet} title={`Started by ${parentTitle}`}>{parentTitle}</span>}
                <span className={classes.rowMeta} title={subline} data-summary={v.statusLine ? true : undefined}>
                  {v.attention?.text || subline || " "}
                </span>
                {v.attention?.kind === "approval" && <AttentionBadge count={v.pending} />}
                <PodBadge pod={v.pod} />
                <UnreadBadge label={v.unread} />
              </span>
            </span>
          )}
        </a>
      </SwipeAction>
      {!selecting && v.attention?.triageKey && (
        <div className={classes.dismiss}>
          <DismissAttention view={v} />
        </div>
      )}
      <div className={classes.rowActions} data-open={menu || undefined}>
        <SessionMenu session={v.item} opened={menu} onChange={setMenu} onSelect={select ? () => select.toggle(v.id, "toggle") : undefined} onArchive={onArchive} />
      </div>
    </div>
  );
});
