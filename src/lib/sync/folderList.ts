// The session list once the user has folders: account-level folders first
// (subfolders, then their sessions), then unfiled sessions in the usual
// sections (status or project). Every child session sits under its parent, together with the
// folders anchored at that parent; a tree takes the most urgent status in it,
// so a child waiting for approval pulls its parent into "Needs attention".
// Archived sessions leave their folders and live parents for the Archive section
// (nested among themselves there) unless `archivedInFolders` is on. Folders and sections list
// every session they would hide; their badges sum those live (rollUp).
// A session's children fold into a strip under it (fleet.ts); in the Archive section they are
// just listed. Accounts without folders use this too, with an empty document.
// Searching falls back to the flat groups (see SessionList).
import { byFolderName, effectiveParent, folderOf, type FolderDoc } from "./folders";
import { FLEET_MIN, FLEET_PEEK, fleetState, vagueTitles } from "./fleet";
import { parseUnreadLabel, unreadLabel } from "./unread";
import { byRank, GROUP_LABEL, GROUP_ORDER, matches, projectName, type Grouping, type ListRow, type SessionFilter, type SessionGroup, type SessionView } from "./sessionList";

const URGENCY: Record<SessionGroup, number> = { attention: 3, active: 2, recent: 1, archived: 0 };

/** Live sessions first; the callers rank within. */
const archivedLast = (a: SessionView, b: SessionView) => Number(a.group === "archived") - Number(b.group === "archived");

export function hasFolders(doc: FolderDoc): boolean {
  return Object.values(doc.folders).some((f) => f.anchor === null);
}

export interface FolderListOptions {
  collapsed: ReadonlySet<string>;
  archivedOpen: boolean;
  grouping?: Grouping;
  /** Projects the user closed, by section key. */
  closed?: ReadonlySet<string>;
  /** Projects with no news since then (ms) fold into one section, open or not. */
  quietBefore?: number;
  quietOpen?: boolean;
  /** Keep archived sessions in their folders and under their parents (default: they move to the Archive section). */
  archivedInFolders?: boolean;
  /** Show empty folders (default: true for direct callers; SessionList hides them unless toggled). */
  showEmptyFolders?: boolean;
  /** Folder ids kept visible even when empty (e.g. folders created in this tab). */
  keepEmptyFolders?: ReadonlySet<string>;
  /** Parents whose fleet is open (default: closed). */
  openFleets?: ReadonlySet<string>;
  /** The open chat: never hidden in a closed fleet. */
  activeId?: string | undefined;
}

interface Stats {
  /** Every session in the tree. */
  members: SessionView[];
  urgency: number;
  /** Newest rank in the tree: a fleet moves up when anything in it wakes. */
  rank: number;
}

/** One badge for several sessions, capped at "99+". */
export function sumUnread(views: readonly SessionView[]): string {
  let count = 0;
  let more = false;
  for (const v of views) {
    const u = parseUnreadLabel(v.unread);
    count += u.count;
    more ||= u.more;
  }
  return unreadLabel(count, more);
}

/** What a closed folder or section hides: approvals, unread replies and running sessions. */
export interface RollUp { approvals: number; unread: string; running: number }
export function rollUp(views: readonly SessionView[]): RollUp {
  return { approvals: views.reduce((n, v) => n + v.pending, 0), unread: sumUnread(views), running: views.filter((v) => fleetState(v) === "working").length };
}

/** Fewer quiet projects than this stay where they are: a fold would save next to nothing. */
const QUIET_MIN = 3;
export const QUIET_KEY = "quiet";

export function folderRows(views: readonly SessionView[], doc: FolderDoc, f: SessionFilter, opts: FolderListOptions): ListRow[] {
  const filtering = !!f.agent || !!f.runtime;
  const shown = filtering ? views.filter((v) => matches(v, [], f)) : views;
  // Few sessions have anything below them; the rest skip the tree bookkeeping.
  const hubs = new Set<string>();
  for (const v of shown) if (v.parentId) hubs.add(v.parentId);
  for (const fd of Object.values(doc.folders)) if (fd.anchor !== null) hubs.add(fd.anchor);
  const inArchive = (v: SessionView) => !opts.archivedInFolders && v.group === "archived";
  // Whether each hub sits in the Archive section: a tree never spans it and the live list.
  const ids = new Map<string, boolean>();
  if (hubs.size) for (const v of shown) if (hubs.has(v.id)) ids.set(v.id, inArchive(v));
  // Parents that lead back to themselves would hang below nothing: each such loop is cut once.
  const cut = new Set<string>();
  const visibleParent = (v: SessionView) => (v.parentId && v.parentId !== v.id && ids.get(v.parentId) === inArchive(v) && !cut.has(v.id) ? v.parentId : null);
  if (hubs.size) {
    const up = new Map<string, string | null>();
    for (const v of shown) if (ids.has(v.id)) up.set(v.id, visibleParent(v));
    const rooted = new Set<string>();
    for (const start of up.keys()) {
      const path = new Set<string>();
      let at: string | null = start;
      while (at && !rooted.has(at) && !path.has(at)) {
        path.add(at);
        at = up.get(at) ?? null;
      }
      if (at && path.has(at)) cut.add(at);
      for (const id of path) rooted.add(id);
    }
  }

  // Archived children a live parent no longer lists: its strip still counts them.
  const away = new Map<string, SessionView[]>();
  for (const v of shown) if (v.parentId && inArchive(v)) push(away, v.parentId, v);
  const archivedUnder = (tree: readonly SessionView[]) => {
    const found = new Set<SessionView>();
    for (const v of tree) for (const c of away.get(v.id) ?? []) found.add(c);
    for (const v of found) for (const c of away.get(v.id) ?? []) found.add(c);
    return found.size;
  };

  // Where each session goes: a folder, under its parent, or the top level.
  const inFolder = new Map<string, SessionView[]>();
  const underParent = new Map<string, SessionView[]>();
  const roots: SessionView[] = [];
  for (const v of shown) {
    const parent = visibleParent(v);
    const fid = folderOf(doc, v.id, v.parentId ?? null);
    // A folder anchored at a hidden parent is hidden too; the session then shows unfiled.
    const filed = fid && !inArchive(v);
    if (filed && (doc.folders[fid]!.anchor === null || doc.folders[fid]!.anchor === parent)) push(inFolder, fid, v);
    else if (parent) push(underParent, parent, v);
    else roots.push(v);
  }
  const subfolders = new Map<string | null, string[]>();
  const anchored = new Map<string, string[]>();
  for (const id of Object.keys(doc.folders)) {
    const fd = doc.folders[id]!;
    const p = effectiveParent(doc, id);
    if (p) push(subfolders, p, id);
    else if (fd.anchor === null) push(subfolders, null, id);
    else if (ids.get(fd.anchor) === false) push(anchored, fd.anchor, id);
  }
  const cmpName = byFolderName(doc);

  // Totals per folder and per session tree, memoized.
  const folderStats = new Map<string, Stats>();
  const treeStats = new Map<string, Stats>();
  const seen = new Set<string>();
  const statsOfTree = (v: SessionView) => {
    let s = treeStats.get(v.id);
    if (s) return s;
    s = { members: [v], urgency: URGENCY[v.group], rank: v.rank };
    if (!hubs.has(v.id)) return s;
    treeStats.set(v.id, s);
    for (const c of underParent.get(v.id) ?? []) add(s, statsOfTree(c));
    for (const fid of anchored.get(v.id) ?? []) add(s, statsOfFolder(fid));
    return s;
  };
  const statsOfFolder = (fid: string) => {
    let s = folderStats.get(fid);
    if (s) return s;
    s = { members: [], urgency: -1, rank: 0 };
    folderStats.set(fid, s);
    if (seen.has(fid)) return s;
    seen.add(fid);
    for (const c of subfolders.get(fid) ?? []) add(s, statsOfFolder(c));
    for (const v of inFolder.get(fid) ?? []) add(s, statsOfTree(v));
    return s;
  };

  const treeRank = (v: SessionView) => (hubs.has(v.id) ? statsOfTree(v).rank : v.rank);
  const byTree = (a: SessionView, b: SessionView) => byRank({ id: a.id, rank: treeRank(a) }, { id: b.id, rank: treeRank(b) });
  // Everything below a session, through its folders and its children's children.
  const descendants = (v: SessionView, into: SessionView[] = [], visited = new Set([v.id])): SessionView[] => {
    const walk = (list: readonly SessionView[]) => {
      for (const c of list) {
        if (visited.has(c.id)) continue;
        visited.add(c.id);
        into.push(c);
        if (hubs.has(c.id)) descendants(c, into, visited);
      }
    };
    const walkFolder = (fid: string) => {
      if (visited.has(fid)) return;
      visited.add(fid);
      walk(inFolder.get(fid) ?? []);
      for (const sub of subfolders.get(fid) ?? []) walkFolder(sub);
    };
    for (const fid of anchored.get(v.id) ?? []) walkFolder(fid);
    walk(underParent.get(v.id) ?? []);
    return into;
  };

  const out: ListRow[] = [];
  const placed = new Set<string>();
  interface Look { inProject?: boolean; member?: boolean; vague?: boolean }
  // Whoever needs the user keeps both lines: the request is the point of the row.
  const sessionRow = (view: SessionView, depth: number, { inProject = false, member, vague }: Look): ListRow => ({
    type: "session", view, depth, inProject,
    ...(member && { member, slim: view.group !== "attention" }),
    ...(vague && { vague }),
  });
  const emitSession = (v: SessionView, depth: number, look: Look = {}) => {
    if (placed.has(v.id)) return;
    placed.add(v.id);
    const { inProject = false } = look;
    out.push(sessionRow(v, depth, look));
    if (!hubs.has(v.id)) return;
    const members = descendants(v);
    if (members.length === 0) return;
    const vagueIds = vagueTitles(v, members);
    const lookOf = (c: SessionView): Look => ({ inProject, member: true, vague: vagueIds.has(c.id) });
    const archived = inArchive(v) ? 0 : archivedUnder([v, ...members]);
    const strip = !inArchive(v) && members.length + archived >= FLEET_MIN;
    const open = !strip || !!opts.openFleets?.has(v.id);
    if (!open) {
      const needy = members.filter((m) => m.group === "attention").sort(byRank);
      const shown = new Set(needy.slice(0, FLEET_PEEK));
      for (const m of members) if (m.id === opts.activeId) shown.add(m);
      out.push({ type: "fleet", parent: v, members, hidden: members.filter((m) => !shown.has(m)), archived, depth, open });
      for (const m of members) placed.add(m.id);
      for (const m of shown) out.push(sessionRow(m, depth + 1, lookOf(m)));
      return;
    }
    if (strip) out.push({ type: "fleet", parent: v, members, hidden: [], archived, depth, open });
    for (const fid of (anchored.get(v.id) ?? []).sort(cmpName)) emitFolder(fid, depth + 1);
    // Requests first, archived last, else the list's sticky order. By group, which holds still under a pointer.
    const place = (c: SessionView) => (c.group === "attention" ? 0 : c.group === "archived" ? 2 : 1);
    for (const c of (underParent.get(v.id) ?? []).sort((a, b) => place(a) - place(b) || byTree(a, b))) emitSession(c, depth + 1, lookOf(c));
  };
  const hideEmpty = filtering || opts.showEmptyFolders === false;
  const keepEmpty = opts.keepEmptyFolders;
  const hasKeptEmpty = (fid: string, visited = new Set<string>()): boolean => {
    if (!keepEmpty || keepEmpty.size === 0 || visited.has(fid)) return false;
    visited.add(fid);
    if (keepEmpty.has(fid)) return true;
    return (subfolders.get(fid) ?? []).some((c) => hasKeptEmpty(c, visited));
  };
  const showFolder = (fid: string) => !hideEmpty || statsOfFolder(fid).members.length > 0 || hasKeptEmpty(fid);

  const emitted = new Set<string>();
  const emitFolder = (fid: string, depth: number) => {
    if (emitted.has(fid)) return;
    emitted.add(fid);
    const s = statsOfFolder(fid);
    if (!showFolder(fid)) return;
    const fd = doc.folders[fid]!;
    const open = !opts.collapsed.has(fid);
    out.push({ type: "folder", id: fid, name: fd.name, anchor: fd.anchor, depth, members: s.members, open });
    if (!open) return;
    for (const c of (subfolders.get(fid) ?? []).sort(cmpName)) emitFolder(c, depth + 1);
    for (const v of (inFolder.get(fid) ?? []).sort((a, b) => archivedLast(a, b) || byTree(a, b))) emitSession(v, depth + 1);
  };

  const top = (subfolders.get(null) ?? []).sort(cmpName).filter(showFolder);
  if (top.length) {
    out.push({ type: "folders", count: top.length });
    for (const fid of top) emitFolder(fid, 0);
  }

  const groups: Record<SessionGroup, SessionView[]> = { attention: [], active: [], recent: [], archived: [] };
  for (const v of roots) {
    const u = hubs.has(v.id) ? statsOfTree(v).urgency : undefined;
    groups[GROUP_ORDER.find((g) => URGENCY[g] === u) ?? v.group].push(v);
  }
  // Unfiled trees in the chosen sections; like the plain list, approvals and
  // the archive stay pinned when grouping by project.
  interface Section { key: string; label: string; group?: SessionGroup; project?: string; list: SessionView[] }
  const sections: Section[] = [];
  const status = (g: SessionGroup) => ({ key: g, label: GROUP_LABEL[g], group: g, list: groups[g] });
  if (opts.grouping === "project") {
    const byProject = new Map<string, SessionView[]>();
    for (const v of [...groups.active, ...groups.recent]) push(byProject, v.project, v);
    const projects = [...byProject.entries()].map(([project, list]) => ({ project, list: list.sort(byTree) }));
    projects.sort((a, b) => treeRank(b.list[0]!) - treeRank(a.list[0]!) || a.project.localeCompare(b.project));
    // The open chat counts as news only while the fold is closed, so opening one in there moves nothing.
    const isQuiet = (v: SessionView) => v.lastActivity < (opts.quietBefore ?? 0) && !v.unread && v.group !== "attention" && fleetState(v) !== "working" && (!!opts.quietOpen || v.id !== opts.activeId);
    const quiet = filtering ? [] : projects.filter((p) => p.list.every((v) => statsOfTree(v).members.every(isQuiet)));
    const folds = quiet.length >= QUIET_MIN && quiet.length < projects.length;
    const rest = new Set(folds ? quiet : []);
    const byName = ({ project, list }: (typeof projects)[number]): Section => ({ key: `p:${project}`, label: projectName(project), project, list });
    sections.push(status("attention"), ...projects.filter((p) => !rest.has(p)).map(byName));
    if (folds) sections.push({ key: QUIET_KEY, label: "Quiet for days", list: quiet.flatMap((p) => p.list) }, ...(opts.quietOpen ? quiet.map(byName) : []));
    sections.push(status("archived"));
  } else {
    sections.push(...GROUP_ORDER.map(status));
  }
  for (const sec of sections) {
    const { list } = sec;
    if (list.length === 0) continue;
    // Projects and the archive can be closed, so they answer for all they would hide.
    const quiet = sec.key === QUIET_KEY;
    const collapsible = quiet || sec.group === "archived" || sec.project !== undefined;
    const open = quiet ? !!opts.quietOpen : sec.group === "archived" ? opts.archivedOpen : !opts.closed?.has(sec.key);
    const members = list.flatMap((v) => statsOfTree(v).members);
    out.push({ type: "header", key: sec.key, label: sec.label, group: sec.group, project: sec.project, count: collapsible ? members.length : list.length, collapsible, open, members });
    // The quiet projects follow as sections of their own.
    if (open && !quiet) for (const v of list.sort(byTree)) emitSession(v, 0, { inProject: sec.project !== undefined });
  }
  return out;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

function add(into: Stats, s: Stats): void {
  for (const v of s.members) into.members.push(v);
  into.rank = Math.max(into.rank, s.rank);
  into.urgency = Math.max(into.urgency, s.urgency);
}
