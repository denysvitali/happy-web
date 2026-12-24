import { describe, expect, it } from "vitest";
import type { MachineItem, Presence, SessionItem } from "./account";
import { sessionStatus } from "./decode";
import { folderRows } from "./folderList";
import { earlyRows } from "./listCache";
import { deriveViews, flattenSections, groupViews, ListOrder, projectSections, statusSections, withoutArchive, type ListRow, type SessionView } from "./sessionList";
import { SessionViews, type ViewInputs } from "./sessionViews";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MIN = 60_000;

function mk(i: number, o: Partial<SessionItem> = {}): SessionItem {
  return {
    id: `s${i}`,
    active: i % 3 === 0,
    activeAt: NOW,
    archived: i % 3 === 2,
    createdAt: 0,
    updatedAt: NOW - i * MIN,
    lifecycle: "",
    lastMessage: { seq: 1, at: NOW - i * MIN },
    meta: { path: `/src/p${i % 7}`, machineId: "m1", summary: { text: `Task ${i}` } },
    metadataVersion: 1,
    agentState: {},
    agentStateVersion: 0,
    undecryptable: false,
    ...o,
  };
}

const machines: MachineItem[] = [{ id: "m1", active: true, activeAt: NOW, meta: { displayName: "laptop" }, metadataVersion: 1 }];
const statusOf = (s: SessionItem, p: ReadonlyMap<string, Presence>, now: number) => sessionStatus({ ...s, thinking: !!p.get(s.id)?.thinking }, now);

function setup(n: number) {
  let derived = 0;
  const order = new ListOrder();
  const model = new SessionViews((...a) => (derived++, statusOf(...a)), order);
  let inputs: ViewInputs = { sessions: Array.from({ length: n }, (_, i) => mk(i)), machines, presence: new Map(), unread: new Map(), inbox: new Map(), now: NOW };
  return {
    order,
    inputs: () => inputs,
    set: (o: Partial<ViewInputs>) => model.update((inputs = { ...inputs, ...o })),
    patch: (id: string, o: Partial<SessionItem>) => model.update((inputs = { ...inputs, sessions: inputs.sessions!.map((s) => (s.id === id ? { ...s, ...o } : s)) })),
    /** Sessions derived since the last call. */
    derived: () => {
      const d = derived;
      derived = 0;
      return d;
    },
  };
}

describe("SessionViews", () => {
  it("derives only the sessions an event touches, whatever the list's size", () => {
    const m = setup(5000);
    const a = m.set({});
    expect(m.derived()).toBe(5000);
    const b = m.patch("s3", { latestText: { seq: 2, at: NOW + 1, text: "Running the tests", mine: false } });
    expect(b.views[3]!.statusLine).toBe("Running the tests");
    expect(b.layout).toBe(a.layout); // text alone moves nothing
    expect(b.views[4]).toBe(a.views[4]);
    m.set({ presence: new Map([["s6", { thinking: true, background: 0, activeAt: NOW }]]) });
    const c = m.set({ unread: new Map([["s9", "1"]]) });
    expect(m.derived()).toBe(3);
    expect(m.set({ unread: new Map([["s9", "2"]]) }).layout).toBe(c.layout); // a busy session counts up in place
  });

  it("ignores heartbeats, and still lets a session go stale", () => {
    const m = setup(3);
    const a = m.set({});
    expect(m.patch("s0", { activeAt: NOW + 5000, updatedAt: NOW + 5000 })).toBe(a);
    expect(m.set({ now: NOW + 9 * MIN }).views[0]!.status).toBe("active");
    expect(m.set({ now: NOW + 11 * MIN }).views[0]!.status).toBe("idle");
  });

  it("follows a request replaced by another without moving rows", () => {
    const m = setup(3);
    const ask = (command: string) => ({ agentState: { requests: { r: { tool: "Bash", arguments: { command }, createdAt: NOW } } } });
    const a = m.patch("s0", ask("make test"));
    expect(a.layout[0]!.group).toBe("attention");
    const b = m.patch("s0", ask("make deploy"));
    expect(b.views[0]!.attention?.text).toBe("make deploy");
    expect(b.layout).toBe(a.layout);
  });

  it("holds the order while held and lands the moves on release", () => {
    const m = setup(6);
    m.set({});
    m.order.held.set(true);
    const before = m.patch("s3", { lastMessage: { seq: 2, at: NOW + 60 * MIN } }).views[3]!.rank;
    expect(before).toBe(NOW - 3 * MIN);
    m.order.held.set(false);
    expect(m.set({}).layout[3]!.rank).toBe(NOW + 60 * MIN);
  });

  it("keeps the Inbox until a session with messages changes", () => {
    const m = setup(6);
    const msg = (id: string) => ({ id, kind: "question", subject: "Which one?", body: "", createdAt: NOW });
    const a = m.patch("s1", { meta: { ...mk(1).meta, inbox: [msg("a")] } });
    expect(a.inbox.map((i) => i.key)).toEqual(["s1/a"]);
    expect(m.patch("s0", { meta: { ...mk(0).meta, summary: { text: "Renamed" } } }).inbox).toBe(a.inbox);
    expect(m.patch("s1", { meta: { ...mk(1).meta, inbox: [msg("a"), msg("b")] } }).inbox).toHaveLength(2);
    expect(m.set({ sessions: m.inputs().sessions!.filter((s) => s.id !== "s1") }).inbox).toEqual([]);
  });

  it("matches a full derivation after any mix of events", () => {
    const m = setup(60);
    const order = new ListOrder();
    // Small LCG: reproducible, and no dependency on Math.random.
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    // What the lists arrange by; the text comes from each row's own view.
    const ids = (vs: readonly SessionView[]) => vs.map((v) => v.id);
    const shape = (rows: ListRow[]) => rows.map((r) => (r.type === "session" ? `${r.view.id}@${r.depth}` : { ...r, ...("members" in r && { members: ids(r.members ?? []) }), ...(r.type === "fleet" && { parent: r.parent.id, hidden: ids(r.hidden) }) }));
    const doc = { folders: { f: { name: "F", parent: null, anchor: null } }, sessions: { s0: "f", s3: "f", s5: "f" } };
    for (let step = 0; step < 400; step++) {
      const id = `s${rnd(60)}`;
      const cur = m.inputs();
      const at = cur.now + step;
      const events: (() => unknown)[] = [
        () => m.patch(id, { lastMessage: { seq: step + 2, at }, latestText: { seq: step + 2, at, text: `step ${step}`, mine: false } }),
        () => m.patch(id, { activeAt: at }),
        () => m.patch(id, { archived: step % 2 === 0 }),
        () => m.patch(id, { active: step % 2 === 0, activeAt: at }),
        () => m.patch(id, { agentState: step % 2 ? {} : { requests: { r: { tool: "Edit", arguments: {}, createdAt: at } } } }),
        () => m.patch(id, { meta: { path: `/src/p${rnd(4)}`, machineId: "m1", parentSessionId: `s${rnd(60)}` } }),
        () => m.set({ presence: new Map(cur.presence).set(id, { thinking: step % 2 === 0, background: 0, activeAt: at }) }),
        () => m.set({ unread: new Map(cur.unread).set(id, String(1 + rnd(5))) }),
        () => m.set({ unread: new Map([...cur.unread].filter(([k]) => k !== id)) }),
        () => m.set({ now: cur.now + 15_000 }),
        () => m.set({ sessions: [...cur.sessions!].reverse() }),
        () => m.set({ sessions: cur.sessions!.some((s) => s.id === id) && rnd(2) ? cur.sessions!.filter((s) => s.id !== id) : [...cur.sessions!.filter((s) => s.id !== id), mk(Number(id.slice(1)))] }),
      ];
      events[rnd(events.length)]!();
      const i = m.inputs();
      const snap = m.set({});
      const full = deriveViews(i.sessions!, (s) => statusOf(s, i.presence, i.now), new Map([["m1", machines[0]!]]), i.now, i.unread, order, i.inbox);
      // Heartbeats keep the older item on purpose.
      const plain = (vs: readonly object[]) => vs.map((v) => ({ ...v, item: undefined }));
      expect(plain(snap.views)).toEqual(plain(full));
      expect(snap.views.map((v) => snap.at.get(v.id))).toEqual(snap.views.map((_, k) => k));
      const list = (vs: typeof snap.views) => [
        shape(flattenSections(projectSections(groupViews(vs)), { archivedOpen: true })),
        shape(folderRows(vs, doc, {}, { collapsed: new Set(), archivedOpen: true, grouping: "project" })),
      ];
      expect(list(snap.layout)).toEqual(list(full));
    }
  });

  it("arranges the early sessions as the whole list will, so nothing moves when the rest arrives", () => {
    let laidOut = 0;
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 40; round++) {
      const all = Array.from({ length: 420 }, (_, i) =>
        mk(i, {
          archived: rnd(5) > 0,
          active: rnd(4) === 0,
          lastMessage: { seq: 1, at: NOW - rnd(5000) * MIN },
          meta: { path: `/src/p${rnd(7)}`, machineId: "m1", summary: { text: `Task ${i}` }, ...(rnd(4) === 0 && { parentSessionId: `s${rnd(430)}` }) },
          ...(rnd(12) === 0 && { agentState: { requests: { r: { tool: "Bash", arguments: { command: "ls" } } } } }),
        } as Partial<SessionItem>),
      );
      const first = earlyRows(all);
      if (!first) continue; // too little to gain
      laidOut++;
      const ids = new Set([...first.ids, ...first.kin]);
      const doc = {
        folders: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}`, { name: `F${rnd(50)}-${i}`, parent: i > 2 ? `f${i - 3}` : null, anchor: null }])),
        sessions: Object.fromEntries(all.filter(() => rnd(3) === 0).map((s) => [s.id, `f${rnd(6)}`])),
      };
      const views = (items: SessionItem[]) => deriveViews(items, (s) => statusOf(s, new Map(), NOW), new Map(machines.map((m) => [m.id, m])), NOW);
      const whole = views(all);
      const early = views(all.filter((s) => ids.has(s.id)));
      for (const grouping of ["project", "status"] as const) {
        const sections = (v: ReturnType<typeof views>) => {
          const g = groupViews(v);
          return withoutArchive(flattenSections(grouping === "project" ? projectSections(g) : statusSections(g), { archivedOpen: false }));
        };
        expect(sections(early)).toEqual(sections(whole));
        const folders = (v: ReturnType<typeof views>) => withoutArchive(folderRows(v, doc, {}, { collapsed: new Set(["f1"]), archivedOpen: false, grouping, showEmptyFolders: false }));
        expect(folders(early)).toEqual(folders(whole));
      }
    }
    expect(laidOut).toBeGreaterThan(10);
  });
});
