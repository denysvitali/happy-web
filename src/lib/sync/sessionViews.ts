// The session list's live model. Socket events touch a session or two out of
// thousands, so only those are derived again, and `layout` tells the lists
// whether anything can have moved: grouping, sorting and folding run off it,
// while each visible row follows its own view.
import type { MachineItem, Presence, SessionItem } from "./account";
import { activityAt } from "./account";
import type { SessionStatus } from "./decode";
import { inboxCatalog, type InboxEntryState, type InboxItem } from "./inbox";
import { deriveView, isMachineOnline, type ListOrder, type SessionView } from "./sessionList";

export interface ViewInputs {
  /** Undefined until the first listing (or the cached one). */
  sessions: readonly SessionItem[] | undefined;
  machines: MachineItem[] | undefined;
  presence: ReadonlyMap<string, Presence>;
  /** Unread badge per session. */
  unread: ReadonlyMap<string, string>;
  inbox: ReadonlyMap<string, InboxEntryState>;
  now: number;
}

/** Immutable; every part keeps its identity until it really changes. */
export interface ViewSnapshot {
  loaded: boolean;
  /** One view per session, in cache order. */
  views: readonly SessionView[];
  /** `views` as of the last change that could move, add or drop a row.
   * Status lines, times and unread counts in it may be stale. */
  layout: readonly SessionView[];
  /** Position in `views` by session id. */
  at: ReadonlyMap<string, number>;
  /** Every Inbox message, newest first. */
  inbox: readonly InboxItem[];
  machines: MachineItem[];
  machinesLoaded: boolean;
  onlineMachines: MachineItem[];
  now: number;
}

const EMPTY: ViewSnapshot = { loaded: false, views: [], layout: [], at: new Map(), inbox: [], machines: [], machinesLoaded: false, onlineMachines: [], now: 0 };

/** A heartbeat only moves `activeAt` (and `updatedAt`, which counts just until
 * a message time is known): the view can keep the item it has. */
function onlyBeat(a: SessionItem, b: SessionItem): boolean {
  if (activityAt(a) !== activityAt(b)) return false;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof SessionItem>) {
    if (k !== "activeAt" && k !== "updatedAt" && a[k] !== b[k]) return false;
  }
  return true;
}

/** Whether replacing `a` with `b` can change more than that one row's text. */
function relayouts(a: SessionView, b: SessionView): boolean {
  return (
    a.rank !== b.rank ||
    a.group !== b.group ||
    a.status !== b.status ||
    !a.unread !== !b.unread ||
    a.pending !== b.pending ||
    a.attention?.kind !== b.attention?.kind ||
    a.title !== b.title ||
    a.project !== b.project ||
    a.agent !== b.agent ||
    a.runtime !== b.runtime ||
    a.parentId !== b.parentId ||
    a.item.archived !== b.item.archived ||
    a.item.active !== b.item.active ||
    a.item.meta.machineId !== b.item.meta.machineId ||
    a.item.meta.path !== b.item.meta.path
  );
}

const inboxMoved = (a: SessionItem, b: SessionItem) =>
  (!!a.meta.inbox?.length || !!b.meta.inbox?.length) && (a.meta !== b.meta || a.archived !== b.archived || a.active !== b.active);

const hasInbox = (s: SessionItem) => !!s.meta.inbox?.length;

const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export class SessionViews {
  private last: ViewInputs | undefined;
  private wasHeld = false;
  private snap = EMPTY;

  constructor(
    private readonly statusOf: (s: SessionItem, presence: ReadonlyMap<string, Presence>, now: number) => SessionStatus,
    private readonly order: ListOrder,
  ) {}

  /** The snapshot for `next`; the previous one when nothing visible changed. */
  update(next: ViewInputs): ViewSnapshot {
    const last = this.last;
    const old = this.snap;
    this.last = next;
    const sessions = next.sessions ?? [];
    const held = this.order.held.get();
    const { dirty, sameIds } = this.diff(last, next, sessions, this.wasHeld && !held);
    this.wasHeld = held;

    const machineMap = new Map((next.machines ?? []).map((m) => [m.id, m]));
    const before = (i: number, id: string) => old.views[sameIds ? i : (old.at.get(id) ?? -1)];
    const views = sameIds && dirty.size === 0 ? old.views : sameIds ? old.views.slice() : new Array<SessionView>(sessions.length);
    let moved = !sameIds;
    let changed = !sameIds;
    let mail = !sameIds;
    const derive = (i: number) => {
      const s = sessions[i]!;
      const prev = before(i, s.id);
      const item = prev && onlyBeat(prev.item, s) ? prev.item : s;
      const v = deriveView(item, this.statusOf(s, next.presence, next.now), machineMap, next.now, next.unread, this.order, next.inbox, prev);
      (views as SessionView[])[i] = v;
      if (v === prev) return;
      changed = true;
      moved ||= !prev || relayouts(prev, v);
      mail ||= !prev || inboxMoved(prev.item, v.item);
    };
    if (sameIds) for (const i of dirty) derive(i);
    else for (let i = 0; i < sessions.length; i++) derive(i);

    const machines = next.machines ?? EMPTY.machines;
    const online = machines === last?.machines && next.now === last.now ? old.onlineMachines : machines.filter((m) => isMachineOnline(m, next.now));
    const snap: ViewSnapshot = {
      loaded: next.sessions !== undefined,
      views: changed ? views : old.views,
      layout: moved ? views : old.layout,
      at: sameIds ? old.at : new Map(sessions.map((s, i) => [s.id, i])),
      inbox: mail ? inboxCatalog(views.map((v) => v.item).filter(hasInbox)) : old.inbox,
      machines,
      machinesLoaded: next.machines !== undefined,
      onlineMachines: sameList(online, old.onlineMachines) ? old.onlineMachines : online,
      now: next.now,
    };
    const same = (Object.keys(snap) as (keyof ViewSnapshot)[]).every((k) => snap[k] === old[k]);
    if (!same) this.snap = snap;
    return this.snap;
  }

  /** Positions to derive again, and whether the ids kept their places. */
  private diff(last: ViewInputs | undefined, next: ViewInputs, sessions: readonly SessionItem[], released: boolean): { dirty: Set<number>; sameIds: boolean } {
    const dirty = new Set<number>();
    const before = last?.sessions ?? [];
    if (!last || before.length !== sessions.length) return { dirty, sameIds: false };
    if (before !== sessions) {
      for (let i = 0; i < sessions.length; i++) {
        if (before[i] === sessions[i]) continue;
        if (before[i]!.id !== sessions[i]!.id) return { dirty, sameIds: false };
        dirty.add(i);
      }
    }
    // These reach every row: the clock, machine names, triage, a released hold.
    if (last.now !== next.now || last.machines !== next.machines || last.inbox !== next.inbox || released) {
      for (let i = 0; i < sessions.length; i++) dirty.add(i);
      return { dirty, sameIds: true };
    }
    const { at } = this.snap;
    const mark = <T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>) => {
      if (a === b) return;
      const add = (id: string) => {
        const i = at.get(id);
        if (i !== undefined) dirty.add(i);
      };
      for (const [id, v] of b) if (a.get(id) !== v) add(id);
      for (const id of a.keys()) if (!b.has(id)) add(id);
    };
    mark(last.presence, next.presence);
    mark(last.unread, next.unread);
    return { dirty, sameIds: true };
  }
}
