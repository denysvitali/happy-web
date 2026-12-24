import { VisuallyHidden } from "@mantine/core";
import { AttentionBadge, StatusDot, UnreadBadge } from "@/components/status";
import { rollUp, type RollUp } from "@/lib/sync/folderList";
import type { SessionView } from "@/lib/sync/sessionList";
import { rowsOf, useSessionViews } from "./useSessionViews";
import classes from "./rollUp.module.css";

const NOTHING: RollUp = { approvals: 0, unread: "", running: 0 };

/** Follows what `members` add up to; undefined while their own rows show it. */
export function useRollUp(members: readonly SessionView[] | undefined): RollUp {
  // A string, so the caller renders again only when a sum changes.
  const sums = useSessionViews((s) => {
    if (!members) return "";
    const { views, at } = rowsOf(s);
    return JSON.stringify(rollUp(members.map((v) => views[at.get(v.id) ?? -1] ?? v)));
  });
  return sums ? (JSON.parse(sums) as RollUp) : NOTHING;
}

export function rollUpText({ approvals, unread, running }: RollUp): string {
  return [approvals && "needs approval", running && `${running} running`, unread && `${unread} unread`].filter(Boolean).join(", ");
}

/** What a closed folder or project hides; `brief` leaves the running ones a dot. */
export function RollUpBadges({ sums, brief }: { sums: RollUp; brief?: boolean }) {
  const { approvals, unread, running } = sums;
  if (!approvals && !unread && !running) return null;
  return (
    <span className={classes.root}>
      <span className={classes.root} aria-hidden>
        <AttentionBadge count={approvals} />
        {running > 0 && (
          <span className={classes.running}>
            <StatusDot status="thinking" label={`${running} running`} />
            {!brief && <span>{running}<span className={classes.word}> running</span></span>}
          </span>
        )}
        <UnreadBadge label={unread} />
      </span>
      <VisuallyHidden>, {rollUpText(sums)}</VisuallyHidden>
    </span>
  );
}
