// A fleet: a session and everything it spawned, shown as one unit. The parent
// row carries a strip that sums its members; folding hides only the members
// that do not need the user (see folderRows).
import { isBusy } from "./decode";
import { hashString, projectName, type SessionView } from "./sessionList";

/** Most urgent first; also the order of the strip's marks and of an open fleet. */
export const FLEET_STATES = ["needs", "failed", "working", "idle", "done", "archived"] as const;
export type FleetState = (typeof FLEET_STATES)[number];

/** Mid-turn without a new message this long reads as "quiet": a hint, not an alarm. */
export const QUIET_MS = 15 * 60_000;
/** Fewer members (archived ones count) than this are simply listed: a strip would cost as much as it hides. */
export const FLEET_MIN = 2;
/** Members needing the user that a closed fleet still lists; the strip counts the rest. */
export const FLEET_PEEK = 3;

/** "failed" comes from the pod and the daemon only: a wrong red mark is worse than a missing one. */
export function fleetState(v: SessionView): FleetState {
  if (v.status === "archived") return "done";
  if (v.attention) return "needs";
  const { meta, lifecycle, latestText } = v.item;
  if (v.pod === "failed" || lifecycle === "errored" || meta.lifecycleState === "errored") return "failed";
  if (isBusy(v.status) || v.pod === "scheduling" || v.pod === "blocked") return "working";
  const turn = meta.lastTurn;
  if (latestText?.mine && latestText.at > (turn?.updatedAt ?? 0)) return "idle";
  return turn?.text?.trim() ? "done" : "idle";
}

export interface FleetSummary {
  /** One letter per member, most urgent first ("nwwdda"). */
  marks: string;
  /** Every count, most urgent first; the strip shows as many as fit. */
  facts: string[];
  tone: "needs" | "failed" | "working" | "settled";
}

const WORD: Record<FleetState, string> = { needs: "need you", failed: "failed", working: "running", idle: "idle", done: "done", archived: "archived" };

/** `archived`: members that sit in the Archive section (or are hidden), so opening the fleet won't show them. */
export function fleetSummary(members: readonly SessionView[], archived: number, now: number): FleetSummary {
  const n: Record<FleetState, number> = { needs: 0, failed: 0, working: 0, idle: 0, done: 0, archived };
  let quiet = 0;
  let newest = 0;
  for (const v of members) {
    const s = fleetState(v);
    n[s]++;
    if (s !== "working") continue;
    newest = Math.max(newest, v.lastActivity);
    if (now - v.lastActivity >= QUIET_MS) quiet++;
  }
  const part = (s: FleetState) => {
    if (s === "needs" && n.needs === 1) return "1 needs you";
    // Only when nothing in the fleet moves: one long build among busy siblings is normal.
    if (s === "working" && quiet === n.working) return `${n.working} running, quiet ${Math.round((now - newest) / 60_000)}m`;
    return `${n[s]} ${WORD[s]}`;
  };
  const present = FLEET_STATES.filter((s) => n[s] > 0);
  return {
    marks: present.map((s) => s[0]!.repeat(n[s])).join(""),
    facts: present.length === 1 && n.done > 1 ? [`All ${n.done} done`] : present.map(part),
    tone: n.needs ? "needs" : n.failed ? "failed" : n.working ? "working" : "settled",
  };
}

const norm = (s: string) => s.trim().toLowerCase();

/** Members whose title says nothing: shared with a sibling or the parent, or
 * just the project's name. Their rows lead with what they last said instead. */
export function vagueTitles(parent: SessionView, members: readonly SessionView[]): ReadonlySet<string> {
  const uses = new Map<string, number>([[norm(parent.title), 1], [norm(projectName(parent.project)), 1]]);
  for (const v of members) uses.set(norm(v.title), (uses.get(norm(v.title)) ?? 0) + 1);
  return new Set(members.filter((v) => uses.get(norm(v.title))! > 1 || unnamed(v)).map((v) => v.id));
}

/** A title that only repeats the project. */
export const unnamed = (v: SessionView) => norm(v.title) === norm(projectName(v.project));

/** A member's one line: its name, then (dimmed) what it last said. */
export function memberLabel(v: SessionView, vague: boolean): { name: string; detail: string } {
  // A request has its own line, so the name falls back to the turn before it.
  const said = v.attention ? (v.item.meta.lastTurn?.text?.trim() ?? "") : v.statusLine;
  if (!vague) return { name: v.title, detail: said };
  return { name: said || v.gitBranch || `${v.title} #${(hashString(v.id) % 1296).toString(36).padStart(2, "0")}`, detail: "" };
}

/** How many sessions started by `ids`, at any depth, are not among them. */
export function startedBy(ids: ReadonlySet<string>, items: readonly { id: string; meta: { parentSessionId?: string | undefined } }[]): number {
  const kids = new Map<string, string[]>();
  for (const { id, meta } of items) {
    if (!meta.parentSessionId) continue;
    const list = kids.get(meta.parentSessionId);
    if (list) list.push(id);
    else kids.set(meta.parentSessionId, [id]);
  }
  const seen = new Set(ids);
  for (const id of seen) for (const kid of kids.get(id) ?? []) seen.add(kid);
  return seen.size - ids.size;
}
