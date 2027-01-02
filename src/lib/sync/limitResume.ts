// "Continue when the usage limit resets": the per-session opt-in that makes the
// daemon send a session on once the limit that stopped its last turn has reset
// (happy-cli-go `limit_resume.go`, metadata `continueOnLimitReset`). Like
// startupResume.ts, only the daemon writes it (RPC `session-limit-resume-set`).
import type { SessionItem } from "./account";
import type { SessionMetadata } from "./decode";

/** `lastTurn` is written just after the turn's own last rows; anything later moved on (the daemon's rule). */
const PUBLISH_DELAY_MS = 2 * 60_000;

/** When the limit that ended the last turn resets (ms); undefined once it has, or once the session went on. */
export function pendingLimitReset(s: SessionItem, now: number): number | undefined {
  const turn = s.meta.lastTurn;
  const at = turn?.limitResetsAt;
  if (s.archived || at === undefined || at <= now) return undefined;
  const ended = turn?.updatedAt ?? Infinity;
  if (s.latestText?.mine && s.latestText.at > ended) return undefined;
  if (s.lastMessage && s.lastMessage.at > ended + PUBLISH_DELAY_MS) return undefined;
  return at;
}

/** Opted in itself, or through the session at the top of its fleet. */
export const continuesOnLimitReset = (m: SessionMetadata, root?: SessionMetadata): boolean =>
  m.continueOnLimitReset === true || root?.continueOnLimitReset === true;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "Limit resets at 14:30", with the date unless it is today. */
export function limitResetLabel(at: number, now: number): string {
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return `Limit resets at ${(today ? timeFmt : dayFmt).format(at)}`;
}
