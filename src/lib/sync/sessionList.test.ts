import { describe, expect, it } from "vitest";
import { homeRows } from "./home";
import type { MachineItem, SessionItem } from "./account";
import { sessionMetadata, sessionStatus, type SessionMetadata } from "./decode";
import { fleetState, fleetSummary, memberLabel, startedBy, vagueTitles } from "./fleet";
import { folderRows, hasFolders, rollUp, type FolderListOptions } from "./folderList";
import { InboxTriage, type InboxEntryState } from "./inbox";
import type { FolderDoc } from "./folders";
import {
  blockedStart,
  lifecycleNotice,
  agentOf,
  deriveViews,
  facets,
  flattenSections,
  projectName,
  projectSections,
  statusSections,
  formatAgo,
  groupViews,
  ListOrder,
  metaLine,
  SETTLE_QUIET_MS,
  podStateOf,
  projectOf,
  repoSlug,
  runtimeOf,
  statusText,
  type SessionView,
  type ListRow,
} from "./sessionList";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MIN = 60_000;

function mk(id: string, meta: SessionMetadata, o: Partial<SessionItem> = {}): SessionItem {
  return {
    id,
    active: true,
    activeAt: NOW,
    archived: false,
    createdAt: NOW - 1000 * MIN,
    updatedAt: NOW - MIN,
    lifecycle: "running",
    meta,
    metadataVersion: 1,
    agentState: {},
    agentStateVersion: 0,
    undecryptable: false,
    ...o,
  };
}

const status = (s: SessionItem) => sessionStatus(s, NOW);
const machines = new Map<string, MachineItem>([["m1", { id: "m1", active: true, activeAt: NOW, meta: { displayName: "laptop" }, metadataVersion: 1 }]]);
const views = (items: SessionItem[]) => deriveViews(items, status, machines, NOW);
const ids = (es: { view: SessionView }[]) => es.map((e) => e.view.id);

describe("session list helpers", () => {
  it("normalizes agents, runtimes and projects", () => {
    expect(agentOf(undefined)).toBe("claude");
    expect(agentOf("Codex")).toBe("codex");
    expect(agentOf("grok-build")).toBe("grok");
    expect(agentOf("antigravity")).toBe("agy");
    expect(runtimeOf({ runtimeType: "kubernetes" })).toBe("kubernetes");
    expect(runtimeOf({ podName: "hs-1" })).toBe("kubernetes");
    expect(runtimeOf({})).toBe("local");
    expect(repoSlug("https://github.com/acme/happy-web.git")).toBe("acme/happy-web");
    expect(repoSlug("git@github.com:acme/infra")).toBe("acme/infra");
    expect(repoSlug("nonsense")).toBe("");
    expect(projectOf({ path: "/home/d/src/app", homeDir: "/home/d" })).toBe("~/src/app");
    expect(projectOf({ path: "/workspace/x", repoUrl: "https://github.com/a/b" })).toBe("a/b");
  });

  it("derives pod state", () => {
    expect(podStateOf(mk("a", {}))).toBeUndefined();
    expect(podStateOf(mk("a", { runtimeType: "kubernetes", podPaused: true }))).toBe("paused");
    expect(podStateOf(mk("a", { runtimeType: "kubernetes", podPhase: "Failed" }))).toBe("failed");
    expect(podStateOf(mk("a", { runtimeType: "kubernetes" }, { lifecycle: "" }))).toBe("scheduling");
    expect(podStateOf(mk("a", { runtimeType: "kubernetes" }))).toBe("ready");
  });

  it("labels where a session runs and what it is doing", () => {
    expect(metaLine({ project: "~/src/app", runtime: "local", machine: "laptop" })).toBe("~/src/app · laptop");
    expect(metaLine({ project: "acme/web", runtime: "kubernetes", machine: "happy-daemon" })).toBe("acme/web · K8s");
    expect(metaLine({ project: "", runtime: "local", machine: "" })).toBe("");
    expect(statusText({ status: "thinking", pending: 0 })).toBe("Working");
    expect(statusText({ status: "thinking", pending: 2 })).toBe("Needs approval");
    expect(statusText({ status: "archived", pending: 1 })).toBe("Archived");
  });

  it("formats relative times", () => {
    expect(formatAgo(NOW - 10_000, NOW)).toBe("now");
    expect(formatAgo(NOW - 5 * MIN, NOW)).toBe("5m");
    expect(formatAgo(NOW - 3 * 60 * MIN, NOW)).toBe("3h");
    expect(formatAgo(NOW - 2 * 24 * 60 * MIN, NOW)).toBe("2d");
    expect(formatAgo(NOW - 30 * 24 * 60 * MIN, NOW)).toMatch(/^May \d+$/);
    expect(formatAgo(Date.UTC(2024, 2, 10), NOW)).toBe("Mar 2024");
    expect(formatAgo(0, NOW)).toBe("");
  });
});

describe("groupViews", () => {
  const items = [
    mk("idle", { flavor: "codex" }, { active: false, updatedAt: NOW - 50 * MIN }),
    mk("live-old", {}, { updatedAt: NOW - 30 * MIN }),
    mk("live-new", { machineId: "m1" }, { updatedAt: NOW - 2 * MIN }),
    mk("ask", {}, { agentState: { requests: { r1: { tool: "Bash", arguments: {}, createdAt: NOW } } } }),
    mk("arch", { runtimeType: "kubernetes" }, { archived: true, active: false, updatedAt: NOW - 90 * MIN }),
    mk("stale", {}, { activeAt: NOW - 20 * MIN, updatedAt: NOW - 20 * MIN }),
  ];

  it("buckets into attention / active / recent / archived, newest first", () => {
    const g = groupViews(views(items));
    expect(ids(g.attention)).toEqual(["ask"]);
    expect(ids(g.active)).toEqual(["live-new", "live-old"]);
    expect(ids(g.recent)).toEqual(["stale", "idle"]);
    expect(ids(g.archived)).toEqual(["arch"]);
  });

  it("filters by query tokens, agent and runtime", () => {
    const v = views(items);
    expect(ids(groupViews(v, { query: "laptop" }).active)).toEqual(["live-new"]);
    expect(ids(groupViews(v, { agent: "codex" }).recent)).toEqual(["idle"]);
    const k8s = groupViews(v, { runtime: "kubernetes" });
    expect(ids(k8s.archived)).toEqual(["arch"]);
    expect(k8s.active).toEqual([]);
    expect(ids(groupViews(v, { query: "  LIVE   new " }).active)).toEqual(["live-new"]);
  });

  it("nests children under a parent in the same group and survives cycles", () => {
    const v = views([
      mk("p", {}, { updatedAt: NOW - 10 * MIN }),
      mk("c", { parentSessionId: "p" }, { updatedAt: NOW - MIN }),
      mk("other", {}, { updatedAt: NOW - 5 * MIN }),
      mk("orphan", { parentSessionId: "gone" }, { updatedAt: NOW - 20 * MIN }),
      mk("x", { parentSessionId: "y" }, { updatedAt: NOW - 30 * MIN }),
      mk("y", { parentSessionId: "x" }, { updatedAt: NOW - 31 * MIN }),
    ]);
    const g = groupViews(v).active;
    expect(g.map((e) => [e.view.id, e.depth])).toEqual([
      ["other", 0],
      ["p", 0],
      ["c", 1],
      ["orphan", 0],
      ["x", 0],
      ["y", 1],
    ]);
  });

  it("emits archived rows only when expanded", () => {
    const g = groupViews(views(items));
    const closed = flattenSections(statusSections(g), { archivedOpen: false });
    expect(closed.filter((r) => r.type === "session")).toHaveLength(5);
    expect(closed.at(-1)).toMatchObject({ type: "header", group: "archived", count: 1, open: false });
    expect(flattenSections(statusSections(g), { archivedOpen: true }).at(-1)).toMatchObject({ type: "session" });
  });

  it("groups live sessions by project, keeping approvals and the archive apart", () => {
    const v = views([
      mk("a1", { path: "/a" }, { updatedAt: NOW - 10 * MIN }),
      mk("b1", { path: "/b" }, { updatedAt: NOW - 2 * MIN }),
      mk("a2", { path: "/a" }, { updatedAt: NOW - MIN, active: false }),
      mk("ask", { path: "/a" }, { updatedAt: NOW - 3 * MIN, agentState: { requests: { r: { tool: "Bash", arguments: {} } } } }),
      mk("old", { path: "/a" }, { archived: true }),
    ]);
    const rows = flattenSections(projectSections(groupViews(v)), { archivedOpen: true });
    expect(rows.map((r) => (r.type === "header" ? `#${r.label}` : r.type === "session" ? r.view.id : r.type))).toEqual(["#Needs attention", "ask", "#a", "a2", "a1", "#b", "b1", "#Archived", "old"]);
    expect(rows.find((r) => r.type === "session" && r.view.id === "a1")).toMatchObject({ inProject: true });
    expect(rows.find((r) => r.type === "session" && r.view.id === "ask")).toMatchObject({ inProject: false });
  });

  it("names projects by their last segment", () => {
    expect(projectName("acme/web")).toBe("web");
    expect(projectName("~/src/app/")).toBe("app");
    expect(projectName("~")).toBe("Home");
    expect(projectName("")).toBe("No project");
  });

  it("puts the branch in the meta line under a project header", () => {
    const v = { project: "acme/web", gitBranch: "main", runtime: "kubernetes" as const, machine: "" };
    expect(metaLine(v, { inProject: true })).toBe("main · K8s");
    expect(metaLine(v)).toBe("acme/web · K8s");
  });

  it("lists facets by frequency", () => {
    expect(facets(views(items))).toEqual({ agents: ["claude", "codex"], runtimes: ["local", "kubernetes"] });
  });

  it("stays linear-ish on large lists", () => {
    const big = Array.from({ length: 5000 }, (_, i) => mk(`s${i}`, { path: `/p/${i}` }, { archived: i % 3 === 0, updatedAt: NOW - i * MIN }));
    const t = performance.now();
    const g = groupViews(views(big), { query: "p" });
    expect(g.archived.length + g.active.length + g.recent.length).toBe(5000);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe("last activity", () => {
  it("uses the newest message time, not the row's updatedAt", () => {
    // updatedAt moved 1m ago on a metadata write; the last message is 3h old.
    const s = mk("a", {}, { updatedAt: NOW - MIN, lastSeq: 9, lastMessage: { seq: 9, at: NOW - 180 * MIN } });
    const [v] = views([s]);
    expect(v!.ago).toBe("3h");
    expect(v!.lastActivity).toBe(NOW - 180 * MIN);
  });

  it("falls back to updatedAt until the message time is known", () => {
    const [v] = views([mk("a", {}, { updatedAt: NOW - 5 * MIN })]);
    expect(v!.ago).toBe("5m");
  });
});

describe("folder list", () => {
  const rows = (items: SessionItem[], doc: FolderDoc, opts: Partial<FolderListOptions> = {}) =>
    folderRows(views(items), doc, {}, { collapsed: new Set(), archivedOpen: false, ...opts }).map((r) =>
      r.type === "session" ? `${"  ".repeat(r.depth)}${r.view.id}` : r.type === "folder" ? `${"  ".repeat(r.depth)}[${r.name} ${r.members.length}${rollUp(r.members).approvals ? "!" : ""}]` : r.type === "folders" ? "#folders" : r.type === "fleet" ? `${"  ".repeat(r.depth)}+${r.members.length}${r.archived ? `+${r.archived}` : ""}/${r.hidden.length}` : `#${r.key}`,
    );
  const pending: Partial<SessionItem> = { agentState: { requests: { r1: { tool: "Bash", arguments: {} } } } };

  it("puts folders first, children under parents and urgency on the tree", () => {
    const doc: FolderDoc = {
      folders: {
        fw: { name: "Work", parent: null, anchor: null },
        fc: { name: "client", parent: "fw", anchor: null },
        fh: { name: "Helpers", parent: null, anchor: "s1" },
      },
      sessions: { s1: "fc", c2: "fh" },
    };
    const items = [
      mk("s1", { machineId: "m1" }, { active: false }),
      mk("c1", { machineId: "m1", parentSessionId: "s1" }, pending),
      mk("c2", { machineId: "m1", parentSessionId: "s1" }, { active: false }),
      mk("r1", { machineId: "m1" }, { active: false }),
      mk("r2", { machineId: "m1", parentSessionId: "r1" }, pending),
      mk("r3", { machineId: "m1" }, { active: false, archived: true }),
    ];
    expect(hasFolders(doc)).toBe(true);
    expect(rows(items, doc, { openFleets: new Set(["s1"]) })).toEqual([
      "#folders",
      "[Work 3!]",
      "  [client 3!]",
      "    s1",
      "    +2/0",
      "      [Helpers 1]",
      "        c2",
      "      c1",
      "#attention",
      "r1",
      "  r2",
      "#archived",
    ]);
    expect(rows(items, doc, { collapsed: new Set(["fw"]) }).slice(0, 3)).toEqual(["#folders", "[Work 3!]", "#attention"]);
  });

  it("folds projects without news into one section", () => {
    const none: FolderDoc = { folders: {}, sessions: {} };
    const DAY = 86_400_000;
    const at = (id: string, project: string, days: number, o: Partial<SessionItem> = {}, meta: SessionMetadata = {}) =>
      mk(id, { path: `/${project}`, ...meta }, { active: false, updatedAt: NOW - days * DAY, ...o });
    const old = [at("b", "b", 5), at("b2", "b", 9), at("c", "c", 6), at("d", "d", 7)];
    const list = (items: SessionItem[], opts: Partial<FolderListOptions> = {}, unread = new Map<string, string>()) =>
      folderRows(deriveViews(items, status, machines, NOW, unread), none, {}, { collapsed: new Set(), archivedOpen: false, grouping: "project", quietBefore: NOW - 3 * DAY, ...opts })
        .map((r) => (r.type === "session" ? r.view.id : r.type === "header" ? `#${r.key} ${r.count}` : r.type));
    const items = [at("a", "a", 1), ...old];
    expect(list(items)).toEqual(["#p:/a 1", "a", "#quiet 4"]);
    // Open, they are listed as ever, right after it.
    const open = ["#p:/a 1", "a", "#quiet 4", "#p:/b 2", "b", "b2", "#p:/c 1", "c", "#p:/d 1", "d"];
    expect(list(items, { quietOpen: true })).toEqual(open);
    // The open chat stays in sight, but opening one in the open fold moves nothing.
    const more = [...items, at("e", "e", 8)];
    expect(list(more, { activeId: "c" })).toEqual(["#p:/a 1", "a", "#p:/c 1", "c", "#quiet 4"]);
    expect(list(items, { quietOpen: true, activeId: "c" })).toEqual(open);
    // Unread replies are news; so is a child at work under a quiet parent.
    expect(list(more, {}, new Map([["d", "1"]]))).toEqual(["#p:/a 1", "a", "#p:/d 1", "d", "#quiet 4"]);
    expect(list([...more, at("kid", "e", 0, {}, { parentSessionId: "e" })])[0]).toBe("#p:/e 2");
    // Not worth a fold: too few, or nothing else to show.
    expect(list(items.slice(0, 4))).not.toContain("#quiet 3");
    expect(list(old)[0]).toBe("#p:/b 2");
  });

  describe("fleets", () => {
    const none: FolderDoc = { folders: {}, sessions: {} };
    const inWork: FolderDoc = { folders: { fw: { name: "Work", parent: null, anchor: null } }, sessions: { p: "fw" } };
    const kid = (id: string, o: Partial<SessionItem> = {}, parentSessionId = "p") => mk(id, { machineId: "m1", parentSessionId }, o);
    const gone: Partial<SessionItem> = { archived: true, active: false };
    const parent = mk("p", { machineId: "m1" });
    const items = [parent, kid("a"), kid("b", gone), kid("c", pending), kid("d", {}, "a"), kid("e", {}, "a"), kid("f", gone, "b")];
    const inline = { archivedInFolders: true };

    it("fold to a strip, keeping whoever needs the user and the open chat", () => {
      expect(rows(items, none, inline)).toEqual(["#attention", "p", "+6/5", "  c"]);
      expect(rows(items, none, { ...inline, activeId: "d" })).toEqual(["#attention", "p", "+6/4", "  c", "  d"]);
      // Open: requests first, archived last; a member's own fleet folds by itself.
      expect(rows(items, none, { ...inline, openFleets: new Set(["p"]) })).toEqual(["#attention", "p", "+6/0", "  c", "  a", "  +2/2", "  b", "    f"]);
      // Many requests: the strip counts what is not listed.
      expect(rows([parent, ...["1", "2", "3", "4", "5"].map((id) => kid(id, pending))], none)).toEqual(["#attention", "p", "+5/2", "  1", "  2", "  3"]);
      // A parent cycle still shows every session once.
      expect(rows([kid("x", {}, "y"), kid("y", {}, "x")], none)).toEqual(["#active", "x", "  y"]);
    });

    it("count archived children they no longer list", () => {
      const archive = ["#archived", "b", "  f"];
      expect(rows(items, none, { archivedOpen: true })).toEqual(["#attention", "p", "+4+2/3", "  c", ...archive]);
      expect(rows(items, none, { archivedOpen: true, openFleets: new Set(["p"]) })).toEqual(["#attention", "p", "+4+2/0", "  c", "  a", "  +2/2", ...archive]);
      // The open chat is no reason to list one that lives in the archive.
      expect(rows(items, none, { activeId: "b" })).toEqual(["#attention", "p", "+4+2/3", "  c", "#archived"]);
      // One left: still a strip, or the finished ones would vanish. None left: a plain row.
      expect(rows([parent, kid("a"), kid("b", gone)], none)).toEqual(["#active", "p", "+1+1/1", "#archived"]);
      expect(rows([parent, kid("b", gone), kid("f", gone)], none)).toEqual(["#active", "p", "#archived"]);
    });

    it("look the same with and without folders", () => {
      const indent = (list: string[]) => list.map((r) => `  ${r}`);
      for (const opts of [{}, { openFleets: new Set(["p"]) }, { activeId: "d" }]) {
        const [, ...fleet] = rows(items, none, opts).slice(0, -1);
        expect(rows(items, inWork, opts)).toEqual(["#folders", "[Work 5!]", ...indent(fleet), "#archived"]);
      }
      // And without any fleet, the tree is exactly what the flat sections made of it.
      // Only its headers also say what they would hide, and projects can be closed.
      const tree = (list: ListRow[]) => list.map((r) => (r.type === "header" ? { ...r, members: undefined, collapsible: r.group === "archived" } : r));
      const plain = views([mk("a", {}, pending), mk("b", { path: "/x" }), mk("c", { path: "/y" }, { active: false }), mk("d", { path: "/x" }), mk("e", {}, gone)]);
      for (const archivedOpen of [true, false]) {
        const g = groupViews(plain);
        expect(tree(folderRows(plain, none, {}, { collapsed: new Set(), archivedOpen, grouping: "project" }))).toEqual(flattenSections(projectSections(g), { archivedOpen }));
        expect(tree(folderRows(plain, none, {}, { collapsed: new Set(), archivedOpen, grouping: "status" }))).toEqual(flattenSections(statusSections(g), { archivedOpen }));
      }
    });

    it("fold away with their project, which counts them but not what is listed elsewhere", () => {
      const calm = [parent, kid("a"), kid("b", gone), kid("d", {}, "a"), kid("f", gone, "b"), mk("solo", { machineId: "m1" })];
      const at = (opts: Partial<FolderListOptions>) => {
        const list = folderRows(views(calm), none, {}, { collapsed: new Set(), archivedOpen: false, grouping: "project", ...opts });
        const head = list.find((r) => r.type === "header" && r.project !== undefined) as Extract<ListRow, { type: "header" }>;
        return { list, head, ids: head.members!.map((m) => m.id).sort() };
      };
      const open = at({});
      expect(open).toMatchObject({ head: { count: 4, open: true, collapsible: true }, ids: ["a", "d", "p", "solo"] });
      const closed = at({ closed: new Set([open.head.key]) });
      expect(closed).toMatchObject({ head: { count: 4, open: false }, ids: open.ids });
      expect(closed.list.map((r) => r.type)).toEqual(["header", "header"]); // the project, the archive
      expect(rollUp(closed.head.members!)).toEqual({ approvals: 0, unread: "", running: 0 });
      // Listed under their parents, the archived ones are in it too.
      expect(at(inline).head.count).toBe(6);
      // Approvals stay pinned above, whatever is closed.
      expect(folderRows(views(items), none, {}, { collapsed: new Set(), archivedOpen: false, grouping: "project", closed: new Set([open.head.key]) }).map((r) => r.type)).toContain("fleet");
    });

    it("sum their members and name those with useless titles", () => {
      const web = (id: string, title: string, meta: SessionMetadata = {}, o: Partial<SessionItem> = {}) =>
        mk(id, { repoUrl: "https://github.com/acme/web", summary: { text: title }, parentSessionId: "p", ...meta }, o);
      const [p, ...m] = views([
        mk("p", { repoUrl: "https://github.com/acme/web", summary: { text: "Ship it" } }),
        web("a", "web", { lastTurn: { text: "Docs refreshed" } }),
        web("b", "Fix login", { lifecycleState: "errored" }),
        web("c", "Same"),
        web("d", "same", {}, gone),
        web("e", "Build", {}, { thinking: true, updatedAt: NOW - 20 * MIN } as Partial<SessionItem>),
        // A message that merely mentions a failure is no failure.
        web("f", "Triage", { lastTurn: { text: "Turn failed: that is what the old log said" } }),
      ]);
      expect(m.map(fleetState)).toEqual(["done", "failed", "idle", "done", "working", "done"]);
      expect(fleetSummary(m, 0, NOW)).toEqual({ marks: "fwiddd", facts: ["1 failed", "1 running, quiet 20m", "1 idle", "3 done"], tone: "failed" });
      expect(fleetSummary([m[4]!], 8, NOW - 19 * MIN)).toEqual({ marks: "waaaaaaaa", facts: ["1 running", "8 archived"], tone: "working" });
      expect(fleetSummary([m[0]!, m[3]!], 0, NOW)).toEqual({ marks: "dd", facts: ["All 2 done"], tone: "settled" });
      expect([...vagueTitles(p!, m)]).toEqual(["a", "c", "d"]);
      expect(memberLabel(m[0]!, true).name).toBe("Docs refreshed");
      expect(startedBy(new Set(["p"]), items)).toBe(6);
      expect(startedBy(new Set(["p", "a"]), items)).toBe(5);
    });
  });

  it("degrades: a child filed outside its parent shows under the parent", () => {
    const doc: FolderDoc = { folders: { fw: { name: "Work", parent: null, anchor: null } }, sessions: { c1: "fw" } };
    expect(rows([mk("s1", { machineId: "m1" }, { active: false }), mk("c1", { machineId: "m1", parentSessionId: "s1" }, { active: false })], doc)).toEqual([
      "#folders",
      "[Work 0]",
      "#recent",
      "s1",
      "  c1",
    ]);
  });
});

describe("folder list: archive and unread", () => {
  const doc: FolderDoc = { folders: { fw: { name: "Work", parent: null, anchor: null } }, sessions: { a: "fw", old: "fw" } };
  const items = [mk("a", { machineId: "m1" }), mk("old", { machineId: "m1" }, { archived: true })];
  const names = (archivedInFolders: boolean) =>
    folderRows(views(items), doc, {}, { collapsed: new Set(), archivedOpen: true, archivedInFolders }).map((r) =>
      r.type === "session" ? r.view.id : r.type === "folder" ? `[${r.name} ${r.members.length}]` : r.type === "header" ? `#${r.key}` : "#folders",
    );

  it("moves archived sessions out of folders unless asked to keep them", () => {
    expect(names(false)).toEqual(["#folders", "[Work 1]", "a", "#archived", "old"]);
    expect(names(true)).toEqual(["#folders", "[Work 2]", "a", "old"]);
  });

  it("takes archived children from their live parent, and live ones from an archived parent", () => {
    const family = [
      mk("p", {}),
      mk("done", { parentSessionId: "p" }, { archived: true }),
      mk("kid", { parentSessionId: "done" }, { archived: true }),
      mk("busy", { parentSessionId: "done" }),
    ];
    const tree = (archivedInFolders: boolean) =>
      folderRows(views(family), doc, {}, { collapsed: new Set(), archivedOpen: true, archivedInFolders, showEmptyFolders: false, openFleets: new Set(["p", "done"]) }).map((r) =>
        r.type === "session" ? `${"  ".repeat(r.depth)}${r.view.id}` : r.type === "header" ? `#${r.key}` : r.type,
      );
    expect(tree(false)).toEqual(["#active", "busy", "p", "#archived", "done", "  kid"]);
    expect(tree(true)).toEqual(["#active", "p", "fleet", "  done", "fleet", "    busy", "    kid"]);
  });

  it("sums unread badges per folder, capped at 99+", () => {
    const d: FolderDoc = { folders: { fw: { name: "Work", parent: null, anchor: null }, fs: { name: "Sub", parent: "fw", anchor: null } }, sessions: { a: "fw", b: "fs", c: "fs" } };
    const label = (unread: Record<string, string>) => {
      const v = deriveViews([mk("a", {}), mk("b", {}), mk("c", {})], status, machines, NOW, new Map(Object.entries(unread)));
      return folderRows(v, d, {}, { collapsed: new Set(), archivedOpen: false }).flatMap((r) => (r.type === "folder" ? [`${r.name}:${rollUp(r.members).unread}`] : []));
    };
    expect(label({})).toEqual(["Work:", "Sub:"]);
    expect(label({ a: "2", b: "3" })).toEqual(["Work:5", "Sub:3"]);
    expect(label({ b: "3+", c: "1" })).toEqual(["Work:4+", "Sub:4+"]);
    expect(label({ a: "60", b: "40" })).toEqual(["Work:99+", "Sub:40"]);
  });
});

describe("folder list grouped by project", () => {
  it("keeps folders on top and puts unfiled live trees into project sections", () => {
    const doc: FolderDoc = { folders: { fw: { name: "Work", parent: null, anchor: null } }, sessions: { a1: "fw" } };
    const v = views([mk("a1", { path: "/a" }), mk("a2", { path: "/a" }, { active: false }), mk("b1", { path: "/b" }, { updatedAt: NOW }), mk("old", { path: "/b" }, { archived: true })]);
    const rows = folderRows(v, doc, {}, { collapsed: new Set(), archivedOpen: true, grouping: "project" });
    expect(rows.map((r) => (r.type === "header" ? `#${r.label}` : r.type === "session" ? r.view.id : r.type === "folder" ? `[${r.name}]` : "#folders"))).toEqual([
      "#folders",
      "[Work]",
      "a1",
      "#b",
      "b1",
      "#a",
      "a2",
      "#Archived",
      "old",
    ]);
    expect(rows.find((r) => r.type === "session" && r.view.id === "b1")).toMatchObject({ inProject: true });
    expect(rows.find((r) => r.type === "session" && r.view.id === "a1")).toMatchObject({ inProject: false });
  });

  it("hides empty folders when showEmptyFolders is false, keeping explicitly kept ones", () => {
    const doc: FolderDoc = {
      folders: {
        fempty: { name: "Empty", parent: null, anchor: null },
        fnew: { name: "JustCreated", parent: null, anchor: null },
        fbusy: { name: "Busy", parent: null, anchor: null },
      },
      sessions: { a1: "fbusy" },
    };
    const v = views([mk("a1", { path: "/a" })]);
    const rows = folderRows(v, doc, {}, { collapsed: new Set(), archivedOpen: false, showEmptyFolders: false, keepEmptyFolders: new Set(["fnew"]) });
    const names = rows.filter((r) => r.type === "folder").map((r) => r.name);
    expect(names).toEqual(["Busy", "JustCreated"]);
  });
});

describe("deriveSessionSummary", () => {
  it("prioritizes approvals, Inbox, ToDos, and lastTurn with git indicators", () => {
    const lastTurn = mk("lt", { path: "/p", lastTurn: { text: "Found 3 sibling handlers.", endedWithQuestion: true, gitDirty: 2, gitAhead: 1, updatedAt: NOW } });
    const todo = mk("td", { path: "/p", todos: [{ id: "t1", content: "Run tests", status: "in_progress", order: 0 }], lastTurn: { text: "Old reply", updatedAt: NOW } });
    const inbox = mk("in", { path: "/p", inbox: [{ id: "m1", kind: "blocked", subject: "Need API key", body: "", createdAt: NOW }] });
    const ask = mk("ak", { path: "/p" }, { agentState: { requests: { r1: { tool: "Bash", arguments: { command: "git status" } } } } });

    const out = deriveViews([lastTurn, todo, inbox, ask], status, machines, NOW);
    const by = new Map(out.map((v) => [v.id, v]));
    expect(by.get("lt")).toMatchObject({ statusLine: "Found 3 sibling handlers.", gitDirty: 2, gitAhead: 1, waitingQuestion: true });
    expect(by.get("td")).toMatchObject({ statusLine: "Run tests" });
    expect(by.get("in")).toMatchObject({ statusLine: "Blocked: Need API key", waitingQuestion: true });
    expect(by.get("ak")).toMatchObject({ statusLine: "Needs OK: git status" });
  });

  it("previews the latest message when it is newer than lastTurn", () => {
    const lastTurn = { text: "Fixed and pushed.", endedWithQuestion: true, updatedAt: NOW - 5 * MIN };
    const text = (at: number, t: string, mine = false) => ({ latestText: { seq: 9, at, text: t, mine } });
    const mid = mk("mid", { path: "/p", lastTurn }, text(NOW - MIN, "Typecheck is clean.\nNow the UI."));
    const you = mk("you", { path: "/p", lastTurn }, text(NOW - MIN, "Raise it to 8GB", true));
    const done = mk("done", { path: "/p", lastTurn }, text(NOW - 6 * MIN, "Typecheck is clean."));
    const fresh = mk("fresh", { path: "/p" }, text(NOW - MIN, "Hi"));

    const by = new Map(deriveViews([mid, you, done, fresh], status, machines, NOW).map((v) => [v.id, v]));
    expect(by.get("mid")).toMatchObject({ statusLine: "Typecheck is clean. Now the UI.", waitingQuestion: false });
    expect(by.get("you")).toMatchObject({ statusLine: "You: Raise it to 8GB" });
    expect(by.get("done")).toMatchObject({ statusLine: "Fixed and pushed.", waitingQuestion: true });
    expect(by.get("fresh")).toMatchObject({ statusLine: "Hi" });
  });
});

describe("ListOrder", () => {
  const T = NOW - 60 * MIN;
  it("ranks by the start of a burst, not the newest message", () => {
    const o = new ListOrder();
    expect(o.place("a", T, "active", true).rank).toBe(T);
    expect(o.place("b", T + MIN, "active", true).rank).toBe(T + MIN);
    // a keeps talking: it stays below b instead of leapfrogging it.
    expect(o.place("a", T + 2 * MIN, "active", true).rank).toBe(T);
    // A long tool call inside a turn is not a quiet spell.
    expect(o.place("a", T + 30 * MIN, "active", false).rank).toBe(T);
  });

  it("moves a session up when it wakes from a quiet spell", () => {
    const o = new ListOrder();
    o.place("a", T, "recent", false);
    const woke = T + SETTLE_QUIET_MS + 1;
    expect(o.place("a", woke, "active", true).rank).toBe(woke);
  });

  it("holds rank and group while held, then lands the moves", () => {
    const o = new ListOrder();
    o.place("a", T, "recent", false);
    o.held.set(true);
    const later = T + 20 * MIN;
    expect(o.place("a", later, "attention", true)).toMatchObject({ rank: T, group: "recent" });
    // Newcomers still appear.
    expect(o.place("n", later, "active", true).rank).toBe(later);
    o.held.set(false);
    expect(o.place("a", later, "attention", true)).toMatchObject({ rank: later, group: "attention" });
  });

  it("feeds deriveViews' rank and group", () => {
    const o = new ListOrder();
    const items = [mk("x", { path: "/x", machineId: "m1" }, { lastMessage: { seq: 1, at: T } })];
    o.held.set(true);
    const [v] = deriveViews(items, status, machines, NOW, undefined, o);
    expect(v!.rank).toBe(T);
  });
});

describe("blockedStart", () => {
  const start = (fields: SessionMetadata = {}, overrides: Partial<SessionItem> = {}) =>
    mk("pod", sessionMetadata.parse({ runtimeType: "kubernetes", lifecycleState: "starting", ...fields }), { lifecycle: "starting", ...overrides });

  it.each([undefined, "", "  ", "PodInitializing", "ContainerCreating"])("allows progress and older daemons (%s)", (podReason) => {
    expect(blockedStart(start({ podReason }))).toBeNull();
    expect(podStateOf(start({ podReason }))).toBe("scheduling");
  });

  it("keeps the image pull title and badge stable across retries, then clears on recovery", () => {
    const podMessage = "runtime: 403 Forbidden";
    const title = "Can't pull the session image";
    for (const podReason of ["ErrImagePull", "ImagePullBackOff", "ErrImagePull"]) {
      const s = start({ podReason, podMessage, podReady: false });
      expect(blockedStart(s)).toEqual({ title, message: podMessage });
      expect(views([s])[0]).toMatchObject({ pod: "blocked", statusLine: title });
    }
    expect(blockedStart(start({ podMessage }))).toBeNull();
    expect(blockedStart(start({ podReason: "ContainerCreating", podMessage }))).toBeNull();
  });

  it("names common errors and preserves unknown reasons even without details", () => {
    expect(blockedStart(start({ podReason: "InvalidImageName" }))?.title).toBe("Invalid session image name");
    expect(blockedStart(start({ podReason: "CreateContainerConfigError" }))?.title).toBe("Can't configure the session container");
    expect(blockedStart(start({ podReason: "FutureError" }))?.title).toBe("FutureError");
  });

  it("ignores stale reasons and defers to the final lifecycle error", () => {
    const podReason = "ErrImagePull";
    for (const lifecycle of ["running", "paused", "archived", "errored"]) {
      expect(blockedStart(start({ podReason, lifecycleState: lifecycle }, { lifecycle }))).toBeNull();
    }
    for (const fields of [{ podReady: true }, { podPaused: true }, { podStatus: "Paused" }, { runtimeType: "local" }]) {
      expect(blockedStart(start({ podReason, ...fields }))).toBeNull();
    }
    expect(blockedStart(start({ podReason }, { archived: true }))).toBeNull();
    const final = start({ podReason, lifecycleState: "errored", lifecycleStateError: "Timed out" }, { lifecycle: "errored" });
    expect(lifecycleNotice(final.meta)).toEqual({ title: "Session failed", tone: "danger", text: "Timed out" });
    expect(views([final])[0]).toMatchObject({ pod: "failed", statusLine: "Error: Timed out" });
  });
});

describe("lifecycleNotice", () => {
  it("maps the daemon's lifecycle error to a tone", () => {
    expect(lifecycleNotice({})).toBeNull();
    expect(lifecycleNotice({ lifecycleState: "errored", lifecycleStateError: "  " })).toBeNull();
    expect(lifecycleNotice({ lifecycleState: "starting", lifecycleStateError: "daemon shutting down" })).toEqual({ tone: "info", title: "Restarting", text: "daemon shutting down" });
    expect(lifecycleNotice({ lifecycleState: "errored", lifecycleStateError: "exec failed" })?.tone).toBe("danger");
    expect(lifecycleNotice({ lifecycleState: "archived", lifecycleStateError: "auto-restart failed: x" })?.tone).toBe("warning");
  });
});

describe("attention queue", () => {
  const item = mk("in", { inbox: [
    { id: "q", kind: "question", subject: "Which client?", createdAt: NOW - 2 },
    { id: "b", kind: "blocked", subject: "Need a review", createdAt: NOW - 1 },
    { id: "g", kind: "goal_reached", subject: "Tests passed", createdAt: NOW },
  ] }, { active: false });

  it("dismisses only the current question, persists across reloads and supports undo while held", () => {
    let saved: Record<string, InboxEntryState> = {};
    const triage = new InboxTriage({ load: () => saved, save: (next) => { saved = next; } });
    const order = new ListOrder();
    const question = (updatedAt: number) => mk("wait", { lastTurn: { text: "Continue?", endedWithQuestion: true, updatedAt } });
    const waiting = question(NOW);
    const view = (session = waiting) => deriveViews([session], status, machines, NOW, undefined, order, triage.states.get())[0]!;
    const key = view().attention!.triageKey!;
    order.held.set(true);
    order.forget(waiting.id);
    const before = triage.setDone(key, true);
    expect(view()).toMatchObject({ group: "active", waitingQuestion: false });
    expect(view().attention).toBeUndefined();
    order.held.set(false);
    triage.reload();
    expect(view(question(NOW)).attention).toBeUndefined();
    expect(view(question(NOW + 1)).group).toBe("attention");
    expect(view({ ...waiting, agentState: { requests: { a: { tool: "Edit", arguments: {} } } } }).attention).toEqual({ kind: "approval", text: "Edit" });
    view();
    order.held.set(true);
    order.forget(waiting.id);
    triage.restore(before);
    expect(view().group).toBe("attention");
  });

  it("keeps unread and unanswered independent and refreshes cached summaries after triage", () => {
    const read = new Map([["in/b", { read: true }]]);
    const first = deriveViews([item], status, machines, NOW, undefined, undefined, read);
    expect(first[0]).toMatchObject({ group: "attention", attention: { kind: "blocked", messageId: "b", triageKey: "in/b" } });
    expect(ids(groupViews(first, { query: "review" }).attention)).toEqual(["in"]);
    const replied = new Map([["in/b", { repliedAt: NOW }]]);
    expect(deriveViews([item], status, machines, NOW, undefined, undefined, replied)[0]?.attention?.messageId).toBe("q");
    const done = new Map([["in/b", { done: true }], ["in/q", { done: true }]]);
    expect(deriveViews([item], status, machines, NOW, undefined, undefined, done)[0]).toMatchObject({ group: "recent", statusLine: "Done — Tests passed" });
  });

  it("puts pending tools first, ignores archives and prioritizes last-turn questions over tasks", () => {
    const pending = { ...item, agentState: { requests: { a: { tool: "Edit", arguments: { file_path: "app.ts" } } } } };
    const waiting = mk("wait", { lastTurn: { text: "Continue?", endedWithQuestion: true }, todos: [{ id: "t", content: "Write tests" }] });
    const [ask, archive, turn] = views([pending, { ...pending, archived: true }, waiting]);
    expect(ask?.attention).toEqual({ kind: "approval", text: "Edit app.ts" });
    expect(archive?.attention).toBeUndefined();
    expect(turn).toMatchObject({ group: "attention", attention: { kind: "question", text: "Continue?" } });
  });
});

describe("Home work inbox", () => {
  const empty = new Set<string>();
  const home = (items: SessionView[], states = new Map<string, InboxEntryState>(), now = NOW) =>
    homeRows(items, states, now, empty, empty);

  it("surfaces turn and lifecycle failures, keeps restarts and live work collapsed, and excludes archived sessions", () => {
    const list = views([
      mk("gps", { lastTurn: { text: "Codex stopped because its app-server turn failed: no progress" } }),
      mk("user", {}, { latestText: { seq: 1, at: NOW, mine: true, text: "Turn failed: example" } }),
      mk("error", { lifecycleState: "errored", lifecycleStateError: "launch failed" }),
      mk("restart", { lifecycleState: "starting", lifecycleStateError: "handoff" }),
      mk("archive", { lifecycleState: "errored" }, { archived: true }),
      mk("busy", { lastTurn: { text: "Previous result" } }),
    ]);
    const result = home(list.map((v) => v.id === "busy" ? { ...v, status: "thinking" } : v));
    expect(result.events.get("gps")?.flag).toBe("Failed");
    expect(result.events.get("error")?.flag).toBe("Failed");
    expect(result.events.get("restart")?.group).toBe("working");
    expect(result.events.get("user")?.group).toBe("online");
    expect(result.events.has("archive")).toBe(false);
    expect(result.rows.filter((r) => r.type === "session")).toHaveLength(2);
    expect(result.caughtUp).toBe(false);
  });

  it("keeps long review histories accessible behind More results", () => {
    const list = views(Array.from({ length: 11 }, (_, i) => mk(String(i), { lastTurn: { text: "Result" } })));
    expect(home(list).rows.filter((r) => r.type === "session")).toHaveLength(5);
    const expanded = homeRows(list, new Map(), NOW, new Set(["more"]), empty);
    expect(expanded.rows.filter((r) => r.type === "session")).toHaveLength(11);
  });

  it("defers a specific result until due, without hiding new results or questions", () => {
    const turn = (updatedAt: number, endedWithQuestion = false) =>
      views([mk("task", { lastTurn: { text: "Output", updatedAt, endedWithQuestion } })]);
    const list = turn(NOW);
    const key = home(list).events.get("task")!.key;
    const later = new Map([[key, { laterUntil: NOW + MIN }]]);
    expect(home(list, later).caughtUp).toBe(true);
    expect(home(list, later).events.get("task")?.group).toBe("later");
    expect(home(list, later, NOW + MIN).events.get("task")?.group).toBe("review");
    expect(home(turn(NOW + 1), later).events.get("task")?.group).toBe("review");
    const done = new Map([[key, { done: true }]]);
    expect(home(list, done).events.get("task")?.group).toBe("done");
    expect(home(turn(NOW + 1, true), done).events.get("task")?.group).toBe("needs");
  });

  it("removes stale results after a reply and distinguishes missing replies from confirmed failures", () => {
    const list = views([mk("task", { machineId: "m1", lastTurn: { text: "Output", updatedAt: NOW - MIN } },
      { latestText: { seq: 2, at: NOW, mine: true, text: "Continue" } })]);
    expect(home(list).events.get("task")?.group).toBe("online");
    expect(home(list, new Map(), NOW + 10 * MIN).events.get("task")?.flag).toBe("Check status");
    expect(homeRows(list, new Map(), NOW, empty, new Set(["m1"])).events.get("task")?.text).toContain("Machine offline");
  });

  it("returns a due reminder above the five most recent results", () => {
    const list = views(Array.from({ length: 8 }, (_, i) => mk(String(i), { lastTurn: { text: "Result" } }, { updatedAt: NOW - (i + 1) * MIN })));
    const key = home(list).events.get("7")!.key;
    const result = home(list, new Map([[key, { laterUntil: NOW }]]));
    expect(result.rows.find((r) => r.type === "session")?.view.id).toBe("7");
  });

  it("does not revive a previous result after handling its goal, or hide newer work behind that goal", () => {
    const inbox = [{ id: "g", kind: "goal_reached", subject: "Built", createdAt: NOW - MIN }];
    const old = { inbox, lastTurn: { text: "Built the app", updatedAt: NOW - 2 * MIN } };
    const states = new Map([["x/g", { laterUntil: NOW + MIN }]]);
    const previous = views([mk("x", old)]);
    expect(home(previous, states).events.get("x")?.group).toBe("later");
    expect(home(previous, new Map([["x/g", { done: true }]])).caughtUp).toBe(true);
    const latest = (mine: boolean) => views([mk("x", old, { latestText: { seq: 2, at: NOW, mine, text: "Test the build" } })]);
    expect(home(latest(false), states).events.get("x")).toMatchObject({ group: "review", text: "Test the build" });
    expect(home(latest(true), states).events.get("x")).toMatchObject({ group: "online", text: "You: Test the build" });
    expect(home(latest(true), states, NOW + 10 * MIN).events.get("x")).toMatchObject({ group: "needs", flag: "Check status" });
  });

  it("defers one Inbox question without hiding another unanswered blocker or a new failure", () => {
    const inbox = [
      { id: "b", kind: "blocked", subject: "Disk full", createdAt: NOW - 2 * MIN },
      { id: "q", kind: "question", subject: "Pause?", createdAt: NOW - MIN },
    ];
    const list = views([mk("x", { inbox })]);
    const states = new Map([["x/q", { laterUntil: NOW + MIN }]]);
    expect(home(list, states).events.get("x")).toMatchObject({ group: "needs", messageId: "b", key: "x/b", text: "Blocked: Disk full" });
    expect(home(list, states, NOW + MIN).events.get("x")?.messageId).toBe("q");
    const failed = views([mk("x", { inbox, lastTurn: { text: "Turn failed: no progress", updatedAt: NOW } })]);
    expect(home(failed, states).events.get("x")?.flag).toBe("Failed");
  });

  it("does not mistake stale stop notices for a failure while the agent is thinking again", () => {
    const [view] = views([mk("x", { lifecycleStateError: "Stopped", lastTurn: { text: "Previous result" } })]);
    expect(home([{ ...view!, status: "thinking" }]).events.get("x")).toMatchObject({ group: "working", text: "Thinking" });
  });

  it("keeps a live permission request ahead of thinking and does not defer a replacement request", () => {
    const request = (id: string) => views([mk("task", {}, { agentState: { requests: { [id]: { tool: "Edit", arguments: {} } } } })])
      .map((v) => ({ ...v, status: "thinking" as const }));
    const key = home(request("one")).events.get("task")!.key;
    const states = new Map([[key, { laterUntil: NOW + MIN }]]);
    expect(home(request("one"), states).caughtUp).toBe(true);
    expect(home(request("two"), states).events.get("task")?.group).toBe("needs");
  });
});
