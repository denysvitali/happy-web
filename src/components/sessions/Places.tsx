// The places the list can show, as one row of buttons: the phone's bottom bar
// (thumb reach), or the row under the sidebar's title. While the list is open,
// "Sessions" is a menu: what needs the user, then every folder and project.
import { Menu } from "@mantine/core";
import { Link } from "@tanstack/react-router";
import { Archive, ArrowUpToLine, Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, CircleAlert, Folder, House, Inbox, List, MessageCircle, MessagesSquare, Moon, Search, SquarePen } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useInbox } from "@/components/inbox/useInbox";
import { ProjectSwatch } from "@/components/status";
import { QUIET_KEY } from "@/lib/sync/folderList";
import { inboxLabel, type InboxBadge } from "@/lib/sync/inbox";
import type { ListRow } from "@/lib/sync/sessionList";
import { OnDemandMenu } from "@/ui/OnDemandMenu";
import { RollUpBadges, useRollUp } from "./RollUp";
import classes from "./places.module.css";

/** A row the menu can jump to. */
export type Anchor = Extract<ListRow, { type: "header" | "folder" }>;
/** Shorter lists of what waits for the user. */
export type Queue = "attention" | "unread";
export const QUEUE_LABEL: Record<Queue, string> = { attention: "Needs you", unread: "Unread" };

interface Props {
  compact: boolean;
  /** Phones: the keyboard or the selection bar takes the bottom edge. */
  hidden: boolean;
  place: "home" | Queue | "all";
  /** What Home's badge counts. */
  waiting: Record<Queue, number>;
  /** How long each queue is, under the current filters; undefined while the list loads. */
  queues?: Record<Queue, number> | undefined;
  /** Folders and sections; none while a queue is shown. */
  anchors: readonly Anchor[];
  onPlace: (place: "home" | Queue | "all") => void;
  onSearch: () => void;
  onJump: (row: Anchor) => void;
  onTop: () => void;
  onFoldAll: (fold: boolean) => void;
  onNew?: (() => void) | undefined;
  /** Sidebar: the list's own menu ends the row. */
  tools?: ReactNode;
}

const capped = (n: number) => (n > 99 ? "99+" : n);

function JumpItem({ row, onJump }: { row: Anchor; onJump: (row: Anchor) => void }) {
  const sums = useRollUp(row.members);
  const folder = row.type === "folder";
  const icon = folder ? <Folder size={14} className={classes.folder} /> : row.project !== undefined ? <ProjectSwatch project={row.project} /> : row.group === "archived" ? <Archive size={14} /> : row.key === QUIET_KEY ? <Moon size={14} /> : row.group === "attention" ? <CircleAlert size={14} className={classes.needs} /> : null;
  return (
    <Menu.Item
      className={classes.item}
      leftSection={<span className={classes.itemIcon}>{icon}</span>}
      rightSection={<span className={classes.itemMeta}><RollUpBadges sums={sums} brief />{folder ? row.members.length : row.count}</span>}
      onClick={() => onJump(row)}
    >
      {folder ? row.name : row.label}
    </Menu.Item>
  );
}

function JumpMenu({ place, queues, anchors, onPlace, onJump, onTop, onFoldAll }: Pick<Props, "place" | "queues" | "anchors" | "onPlace" | "onJump" | "onTop" | "onFoldAll">) {
  const foldable = anchors.filter((a) => a.type === "folder" || a.project !== undefined);
  const allClosed = foldable.every((a) => !a.open);
  return (
    <>
      {place !== "all" && <Menu.Item className={classes.item} leftSection={<span className={classes.itemIcon}><List size={14} /></span>} onClick={() => onPlace("all")}>All sessions</Menu.Item>}
      {(["attention", "unread"] as const).map((q) => (
        <Menu.Item
          key={q}
          className={classes.item}
          leftSection={<span className={classes.itemIcon}>{q === "attention" ? <CircleAlert size={14} className={classes.needs} /> : <MessageCircle size={14} className={classes.folder} />}</span>}
          rightSection={place === q ? <Check size={14} aria-label="Shown" /> : <span className={classes.itemMeta}>{queues && queues[q]}</span>}
          onClick={() => onPlace(place === q ? "all" : q)}
        >
          {QUEUE_LABEL[q]}
        </Menu.Item>
      ))}
      <Menu.Divider />
      {anchors.length > 0 && (
        <>
          <div className={classes.jump}>
            {anchors.map((a) => <JumpItem key={a.type === "folder" ? a.id : a.key} row={a} onJump={onJump} />)}
          </div>
          <Menu.Divider />
        </>
      )}
      {foldable.length > 0 && (
        <Menu.Item className={classes.item} leftSection={<span className={classes.itemIcon}>{allClosed ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}</span>} onClick={() => onFoldAll(!allClosed)}>
          {allClosed ? "Expand all" : "Collapse all"}
        </Menu.Item>
      )}
      <Menu.Item className={classes.item} leftSection={<span className={classes.itemIcon}><ArrowUpToLine size={14} /></span>} onClick={onTop}>Back to top</Menu.Item>
    </>
  );
}

/** One tap to the unread sessions, and in the sidebar one tap back. */
export function UnreadButton({ compact, count, pressed, onPlace }: { compact: boolean; count: number; pressed: boolean; onPlace: Props["onPlace"] }) {
  return (
    <button
      type="button"
      className={compact ? classes.unreadPill : classes.place}
      data-unread
      data-none={!count || undefined}
      aria-pressed={pressed}
      aria-label={count ? `Show unread, ${count}` : "Show unread"}
      title={compact ? undefined : "Unread"}
      onClick={() => onPlace(pressed ? "all" : "unread")}
    >
      {compact ? "Unread" : <MessageCircle size={16} strokeWidth={2} aria-hidden />}
      {count > 0 && <span className={classes.badge} data-tone="unread">{capped(count)}</span>}
    </button>
  );
}

/** Presentational, so the components demo can show it. */
export function PlacesView({ compact, hidden, place, waiting, inbox, onPlace, onSearch, onNew, tools, ...menu }: Props & { inbox: InboxBadge }) {
  const [open, setOpen] = useState(false);
  const { attention: needs, unread } = waiting;
  const size = compact ? 22 : 14;
  const stroke = compact ? 1.75 : 2;
  const listed = place !== "home";
  const name = place === "attention" || place === "unread" ? QUEUE_LABEL[place] : "Sessions";
  const Chevron = compact ? ChevronUp : ChevronDown;
  const homeLabel = ["Home", needs && `${needs} need${needs === 1 ? "s" : ""} you`, unread && `${unread} unread`].filter(Boolean).join(", ");
  return (
    <div className={classes.places} data-hidden={(compact && hidden) || undefined} role="group" aria-label="Session views">
      <button type="button" className={classes.place} data-home aria-pressed={!listed} aria-label={homeLabel} onClick={() => onPlace("home")}>
        <span className={classes.glyph}><House size={size} strokeWidth={stroke} aria-hidden /></span>
        <span data-word>Home</span>
        {needs + unread > 0 && <span className={classes.badge} data-tone={needs ? "needs" : "unread"}>{capped(needs || unread)}</span>}
      </button>
      <OnDemandMenu
        disabled={!listed}
        position={compact ? "top" : "bottom-start"}
        width={compact ? 300 : 260}
        shadow="md"
        opened={open}
        onChange={setOpen}
        target={
          <button
            type="button"
            className={classes.place}
            aria-pressed={listed}
            aria-label={listed ? `${name}: choose a view or jump to a project` : "Sessions"}
            onClick={listed ? undefined : () => onPlace("all")}
          >
            <span className={classes.glyph}>
              <MessagesSquare size={size} strokeWidth={stroke} aria-hidden />
              {listed && compact && <Chevron size={14} strokeWidth={2.5} aria-hidden />}
            </span>
            <span>{name}</span>
            {listed && !compact && <Chevron className={classes.chevron} size={13} strokeWidth={2.5} aria-hidden />}
          </button>
        }
      >
        <JumpMenu place={place} onPlace={onPlace} {...menu} />
      </OnDemandMenu>
      {compact && (
        <Link to="/inbox" className={classes.place} aria-label={inboxLabel(inbox)}>
          <span className={classes.glyph}><Inbox size={size} strokeWidth={stroke} aria-hidden /></span>
          <span>Inbox</span>
          {inbox.waiting + inbox.news > 0 && <span className={classes.badge} data-tone={inbox.waiting ? "needs" : "unread"} data-dot={!inbox.waiting || undefined}>{inbox.waiting ? capped(inbox.waiting) : null}</span>}
        </Link>
      )}
      {!compact && <UnreadButton compact={false} count={menu.queues?.unread ?? 0} pressed={place === "unread"} onPlace={onPlace} />}
      <button type="button" className={classes.place} data-search aria-label="Search sessions" title={compact ? undefined : "Search ( / )"} onClick={onSearch}>
        <span className={classes.glyph}><Search size={compact ? size : 16} strokeWidth={stroke} aria-hidden /></span>
        {compact && <span>Search</span>}
      </button>
      {compact && (
        <button type="button" className={classes.place} data-new aria-label="New session" disabled={!onNew} onClick={onNew}>
          <SquarePen size={21} strokeWidth={1.9} aria-hidden />
        </button>
      )}
      {tools}
    </div>
  );
}

export function Places(props: Props) {
  const { badge } = useInbox();
  return <PlacesView {...props} inbox={badge} />;
}
