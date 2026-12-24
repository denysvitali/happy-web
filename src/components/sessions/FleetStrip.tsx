import { Check, ChevronRight, CircleAlert, CircleX } from "lucide-react";
import { memo } from "react";
import { StatusDot, UnreadBadge } from "@/components/status";
import { FLEET_STATES, fleetSummary, type FleetState, type FleetSummary } from "@/lib/sync/fleet";
import { sumUnread } from "@/lib/sync/folderList";
import type { ListRow, SessionView } from "@/lib/sync/sessionList";
import { rowsOf, useSessionViews } from "./useSessionViews";
import classes from "./sessions.module.css";
import fc from "./fleet.module.css";

/** Virtualizer slot heights (px), next to ROW_HEIGHT in SessionRow. */
export const STRIP_HEIGHT = 28;
export const STRIP_HEIGHT_COMPACT = 40;
/** One mark per member up to here; larger fleets get proportional bars. */
const MARKS_MAX = 12;
const BARS_PX = 84;

const LABEL: Record<FleetState, string> = { needs: "Needs you", failed: "Failed", working: "Running", idle: "Idle", done: "Done", archived: "Archived" };

function MarkIcon({ state }: { state: FleetState }) {
  if (state === "needs") return <CircleAlert size={16} strokeWidth={2.25} />;
  if (state === "failed") return <CircleX size={16} strokeWidth={2.25} />;
  if (state === "done") return <Check size={15} strokeWidth={2.5} />;
  return <StatusDot status={state === "working" ? "thinking" : "offline"} label={LABEL[state]} />;
}

/** A member's state, where other rows have an avatar. */
export function FleetMark({ state }: { state: FleetState }) {
  return (
    <span className={fc.mark} data-state={state} role="img" aria-label={LABEL[state]}>
      <MarkIcon state={state} />
    </span>
  );
}

function Marks({ marks }: { marks: string }) {
  const states = FLEET_STATES.map((state) => ({ state, count: marks.split(state[0]!).length - 1 })).filter((s) => s.count > 0);
  return (
    <span className={fc.marks} aria-hidden>
      {marks.length <= MARKS_MAX
        ? states.flatMap(({ state, count }) => Array.from({ length: count }, (_, i) => <span key={state + i} data-state={state} />))
        : states.map(({ state, count }) => <span key={state} data-state={state} style={{ width: Math.max(5, Math.round((count / marks.length) * BARS_PX)) }} />)}
    </span>
  );
}

interface StripProps {
  summary: FleetSummary;
  parentTitle: string;
  open: boolean;
  onToggle: () => void;
  /** Unread replies of the members without a row. */
  unread?: string;
  depth?: number;
  last?: boolean;
}

/** The strip itself (presentational; also used by the components demo). */
export function StripView({ summary: { marks, facts, tone }, parentTitle, open, onToggle, unread = "", depth = 0, last }: StripProps) {
  return (
    <div className={`${classes.row} ${fc.strip}`} data-last={last || undefined} data-tone={tone} style={{ "--depth": depth } as React.CSSProperties}>
      <button
        type="button"
        className={`${classes.rowLink} ${fc.button}`}
        title={facts.join(" · ")}
        aria-expanded={open}
        aria-label={`${marks.length} sessions started by ${parentTitle}${unread ? `, ${unread} unread` : ""}: ${facts.join(", ")}`}
        onClick={onToggle}
      >
        <span className={fc.lead}>
          <ChevronRight size={14} strokeWidth={2.25} className={fc.chevron} data-open={open || undefined} />
        </span>
        <Marks marks={marks} />
        <span className={fc.facts}>
          {facts.map((f) => (
            <span key={f}>{f}</span>
          ))}
        </span>
        {unread && (
          <span className={fc.unread}>
            <UnreadBadge label={unread} />
          </span>
        )}
      </button>
    </div>
  );
}

/** Sums a parent's members on one line and opens them; follows them live. */
export const FleetStrip = memo(function FleetStrip({ row: r, onToggle, last }: { row: Extract<ListRow, { type: "fleet" }>; onToggle: (id: string) => void; last: boolean }) {
  // A string, so the strip renders again only when what it says changes.
  const said = useSessionViews((s) => {
    const { views, at } = rowsOf(s);
    const now = (v: SessionView) => views[at.get(v.id) ?? -1] ?? v;
    return JSON.stringify([fleetSummary(r.members.map(now), r.archived, s.now), sumUnread(r.hidden.map(now))]);
  });
  const [summary, unread] = JSON.parse(said) as [FleetSummary, string];
  return <StripView summary={summary} parentTitle={r.parent.title} open={r.open} onToggle={() => onToggle(r.parent.id)} unread={unread} depth={r.depth} last={last} />;
});
