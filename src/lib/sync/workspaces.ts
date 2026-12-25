// Workspace volumes of Kubernetes sessions that no Pod uses, and freeing them
// before the daemon's cleanup does (machine RPCs `session-workspaces-list` /
// `session-workspace-delete`, happy-cli-go `internal/daemon/session_workspaces.go`).
import { z } from "zod/mini";
import type { SessionItem } from "./account";
import { sessionTitle } from "./decode";

const num = z.catch(z.optional(z.number()), undefined);

const workspace = z.object({
  sessionId: z.string(),
  claim: z.string(),
  node: z.catch(z.string(), ""),
  createdAt: z.catch(z.number(), 0),
  lastActiveAt: num,
  /** When the cleanup may delete it; absent: it never will. */
  deleteAt: num,
  /** Measured by the session's agent after a turn; absent from older ones. */
  sizeBytes: num,
  /** The session itself was deleted. */
  gone: z.catch(z.boolean(), false),
});
export type Workspace = z.infer<typeof workspace>;

const listReply = z.object({
  success: z.catch(z.boolean(), false),
  error: z.catch(z.string(), ""),
  supported: z.catch(z.boolean(), false),
  workspaces: z.catch(z.array(workspace), []),
  unidentified: z.catch(z.number(), 0),
});

export interface Workspaces {
  supported: boolean;
  workspaces: Workspace[];
  /** Volumes the daemon could not tie to this machine, so nobody can delete them here. */
  unidentified: number;
}

export function parseWorkspaces(raw: unknown): Workspaces {
  const r = listReply.safeParse(raw);
  if (!r.success) throw new Error("unexpected reply from the daemon");
  if (!r.data.success) throw new Error(r.data.error || "the daemon couldn't list the workspaces");
  return { supported: r.data.supported, workspaces: r.data.workspaces, unidentified: r.data.unidentified };
}

const deleteReply = z.object({ success: z.catch(z.boolean(), false), error: z.catch(z.string(), "") });

export function checkWorkspaceDeleted(raw: unknown): void {
  const r = deleteReply.safeParse(raw);
  if (!r.success || !r.data.success) throw new Error((r.success && r.data.error) || "the daemon didn't delete the workspace");
}

export interface WorkspaceRow extends Workspace {
  title: string;
  /** What the session's last turn left unpushed. "unknown": it never said. */
  unsaved: { dirty: number; ahead: number } | "unknown" | null;
}

export interface NodeGroup {
  node: string;
  rows: WorkspaceRow[];
  bytes: number;
}

export const totalBytes = (rows: readonly Workspace[]): number => rows.reduce((n, r) => n + (r.sizeBytes ?? 0), 0);

/** Rows by the node whose disk they fill, largest first; within one, those the
 * cleanup takes next come first and those it never takes last. */
export function workspacesByNode(list: readonly Workspace[], sessions: readonly SessionItem[]): NodeGroup[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const groups = new Map<string, WorkspaceRow[]>();
  for (const w of list) {
    const s = byId.get(w.sessionId);
    const turn = s?.meta.lastTurn;
    const dirty = turn?.gitDirty ?? 0;
    const ahead = turn?.gitAhead ?? 0;
    const row: WorkspaceRow = {
      ...w,
      title: s ? sessionTitle(s.meta, s.id) : w.gone ? "Deleted session" : `Session ${w.sessionId.slice(0, 8)}`,
      unsaved: !turn ? "unknown" : dirty > 0 || ahead > 0 ? { dirty, ahead } : null,
    };
    const rows = groups.get(w.node);
    if (rows) rows.push(row);
    else groups.set(w.node, [row]);
  }
  return [...groups]
    .map(([node, rows]) => ({
      node,
      rows: rows.sort((a, b) => (a.deleteAt ?? Infinity) - (b.deleteAt ?? Infinity) || a.createdAt - b.createdAt),
      bytes: totalBytes(rows),
    }))
    .sort((a, b) => b.bytes - a.bytes || b.rows.length - a.rows.length || a.node.localeCompare(b.node));
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function unsavedText(u: WorkspaceRow["unsaved"]): string {
  if (!u) return "";
  if (u === "unknown") return "Unpushed work unknown";
  return [u.dirty > 0 && count(u.dirty, "uncommitted file"), u.ahead > 0 && count(u.ahead, "unpushed commit")].filter(Boolean).join(", ");
}

/** "Deleted in 3h". The cleanup runs every half hour, so a passed time is "soon". */
export function cleanupText(deleteAt: number | undefined, now: number): string {
  if (deleteAt === undefined) return "Kept until you delete it";
  const minutes = Math.ceil((deleteAt - now) / 60_000);
  if (minutes <= 0) return "Deleted soon";
  if (minutes < 60) return `Deleted in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `Deleted in ${hours}h` : `Deleted in ${Math.round(hours / 24)}d`;
}

export const workspacesKey = (machineId: string) => ["session-workspaces", machineId] as const;
