// Pure session-list model: per-session display data, grouping (needs
// attention / active / recent / archived), filtering and sorting. One pass
// per change; per-session derivation is cached on the (immutable) SessionItem.
import { SECRET_TOOL } from "./secretInput";
import { activityAt, type MachineItem, type SessionItem } from "./account";
import { MACHINE_PRESENCE_MS, STATUS_LABEL, displayPath, isBusy, machineName, sessionTitle, type SessionMetadata, type SessionStatus } from "./decode";
import { needsReply, sessionInbox, type InboxEntryState } from "./inbox";
import { limitResetLabel, pendingLimitReset } from "./limitResume";
import { Store } from "./store";
import { sessionTodos } from "./todos";

export type Runtime = "local" | "kubernetes";
export type SessionGroup = "attention" | "active" | "recent" | "archived";
export type PodState = "scheduling" | "blocked" | "ready" | "paused" | "failed";

export const GROUP_ORDER: readonly SessionGroup[] = ["attention", "active", "recent", "archived"];
export const GROUP_LABEL: Record<SessionGroup, string> = {
  attention: "Needs attention",
  active: "Active",
  recent: "Recent",
  archived: "Archived",
};

/** The next decision for a session. Inbox replies have their own thread. */
export interface Attention {
  kind: "approval" | "question" | "blocked";
  text: string;
  /** Inbox or completed turn. Live tool requests require a decision. */
  triageKey?: string;
  messageId?: string;
  createdAt?: number;
}

export interface SessionView {
  id: string;
  item: SessionItem;
  title: string;
  /** owner/repo when known, else the ~-relative path. */
  project: string;
  gitBranch: string;
  agent: string;
  runtime: Runtime;
  /** Machine display name (or host); secondary text only. */
  machine: string;
  pod: PodState | undefined;
  parentId: string | undefined;
  status: SessionStatus;
  /** Pending permission requests. */
  pending: number;
  /** Plain-English current status (approval / Inbox / ToDo / lastTurn); empty falls back to metaLine. */
  statusLine: string;
  /** Uncommitted files in the session's worktree (from metadata.lastTurn). */
  gitDirty: number;
  /** Unpushed commits in the session's worktree (from metadata.lastTurn). */
  gitAhead: number;
  /** True when the agent's last turn ended with a question or set_status(waiting=true). */
  waitingQuestion: boolean;
  attention?: Attention;
  /** Unread agent replies badge ("3", "99+"), "" when all read. */
  unread: string;
  group: SessionGroup;
  /** Newest message time (see activityAt); heartbeats do not move it. */
  lastActivity: number;
  /** Sort key: when the current burst of activity began (see ListOrder). */
  rank: number;
  ago: string;
  /** Lower-cased haystack for search. */
  search: string;
}

// ---- agents -------------------------------------------------------------------

const AGENT_ALIASES: Record<string, string> = {
  "grok-build": "grok",
  "deepseek-harness": "deepseek",
  prime: "prime-agent",
  primeagent: "prime-agent",
  openai: "codex",
  antigravity: "agy",
};

export const AGENT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  grok: "Grok",
  agy: "Antigravity",
  deepseek: "DeepSeek",
  har: "Har",
  perplexity: "Perplexity",
  "prime-agent": "Prime",
  gemini: "Gemini",
};

/** A missing flavor means Claude. */
export function agentOf(flavor: string | undefined): string {
  const f = (flavor ?? "").trim().toLowerCase();
  if (!f) return "claude";
  return AGENT_ALIASES[f] ?? f;
}

export function agentLabel(agent: string): string {
  return AGENT_LABEL[agent] ?? (agent ? agent[0]!.toUpperCase() + agent.slice(1) : "Agent");
}

// ---- metadata helpers ---------------------------------------------------------

export function runtimeOf(m: SessionMetadata): Runtime {
  return m.runtimeType?.toLowerCase() === "kubernetes" || !!m.podName ? "kubernetes" : "local";
}

/** "owner/repo" from https, ssh or scp-style git URLs. */
export function repoSlug(url: string | undefined): string {
  if (!url) return "";
  const m = url
    .trim()
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "")
    .match(/[/:]([^/:]+)\/([^/:]+)$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

export function projectOf(m: SessionMetadata): string {
  return repoSlug(m.repoUrl) || repoSlug(m.gitRemoteUrl) || displayPath(m);
}

function podPaused(m: SessionMetadata) {
  return m.podPaused || m.podStatus?.toLowerCase() === "paused";
}

/** A retryable startup problem. Image pull retries alternate between two reasons. */
export function blockedStart(s: SessionItem) {
  const m = s.meta;
  if (s.archived || s.lifecycle !== "starting" || m.lifecycleState !== "starting" ||
      runtimeOf(m) !== "kubernetes" || podPaused(m) || m.podReady) return null;

  const reason = m.podReason?.trim();
  if (!reason || reason === "PodInitializing" || reason === "ContainerCreating") return null;
  let title = reason;
  switch (reason) {
    case "ErrImagePull":
    case "ImagePullBackOff":
      title = "Can't pull the session image";
      break;
    case "InvalidImageName":
      title = "Invalid session image name";
      break;
    case "CreateContainerConfigError":
      title = "Can't configure the session container";
      break;
    case "CrashLoopBackOff":
      title = "The session container keeps crashing";
      break;
  }
  return { title, message: m.podMessage };
}

/** The Pod's display state, minus "archived" (that is the status). */
export function podStateOf(s: SessionItem): PodState | undefined {
  const m = s.meta;
  if (runtimeOf(m) !== "kubernetes" || s.archived) return undefined;
  if (podPaused(m)) return "paused";
  if (blockedStart(s)) return "blocked";
  const phase = m.podPhase?.toLowerCase() ?? "";
  const lc = s.lifecycle.toLowerCase();
  if (phase === "failed" || lc === "errored") return "failed";
  if (phase === "running" || lc === "running") return "ready";
  return "scheduling";
}

export function pendingRequests(s: SessionItem): number {
  const r = s.agentState.requests;
  return r ? Object.keys(r).length : 0;
}

const NO_INBOX: ReadonlyMap<string, InboxEntryState> = new Map();

function compactLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function requestSummary(s: SessionItem, pending: number): { statusLine: string; attention: Attention } {
  const reqs = s.agentState.requests;

  for (const k in reqs) {
    const req = reqs[k]!;
    const args = req.arguments && typeof req.arguments === "object" ? (req.arguments as Record<string, unknown>) : undefined;
    if (req.tool === "AskUserQuestion" && Array.isArray(args?.questions)) {
      const first = args.questions[0] as Record<string, unknown> | undefined;
      if (typeof first?.question === "string" && first.question.trim()) {
        const text = compactLine(first.question);
        return { statusLine: `Waiting on you: ${text}`, attention: { kind: "question", text } };
      }
    }
    if ((req.tool === "Bash" || req.tool === "bash") && typeof args?.command === "string" && args.command.trim()) {
      const text = compactLine(args.command, 80);
      return { statusLine: `Needs OK: ${text}`, attention: { kind: "approval", text } };
    }
    if (req.tool === SECRET_TOOL) {
      const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
      const text = compactLine(reason ? `Private input: ${reason}` : "Private input", 80);
      return { statusLine: `Waiting on you: ${text}`, attention: { kind: "approval", text } };
    }
    const more = pending > 1 ? ` (+${pending - 1} more)` : "";
    const target = typeof args?.file_path === "string" ? ` ${args.file_path}` : "";
    return {
      statusLine: `Needs OK to use ${compactLine(req.tool + target)}${more}`,
      attention: { kind: "approval", text: compactLine(`${req.tool}${target}${more}`) },
    };
  }
  return { statusLine: "Needs approval", attention: { kind: "approval", text: "Review request" } };
}

export interface LifecycleNotice {
  tone: "info" | "warning" | "danger";
  title: string;
  text: string;
}

/**
 * The daemon's `lifecycleStateError` (start failures, failed auto-restarts,
 * restart handoffs) as something to show. `starting` + an error is the daemon
 * handing the session to its replacement, not a failure.
 */
export function lifecycleNotice(meta: SessionMetadata): LifecycleNotice | null {
  const text = meta.lifecycleStateError?.trim();
  if (!text) return null;
  if (meta.lifecycleState === "starting") return { tone: "info", title: "Restarting", text };
  if (meta.lifecycleState === "errored") return { tone: "danger", title: "Session failed", text };
  return { tone: "warning", title: "Session stopped", text };
}

/**
 * Derives a plain-English status line from everything the session already
 * carries in encrypted metadata: pending approvals/questions, unresolved Inbox
 * messages, active Happy ToDos, or the latest message: the daemon/agent
 * `metadata.lastTurn` (the end-of-turn takeaway), unless a newer main-thread
 * text arrived since (a reply mid-turn, or the user's own message).
 */
export function deriveSessionSummary(
  s: SessionItem,
  pending: number,
  inboxStates: ReadonlyMap<string, InboxEntryState> = NO_INBOX,
): Pick<SessionView, "statusLine" | "gitDirty" | "gitAhead" | "waitingQuestion" | "attention"> {
  const lt = s.meta.lastTurn;
  const live = s.latestText && s.latestText.at > (lt?.text?.trim() ? (lt.updatedAt ?? 0) : 0) ? s.latestText : undefined;
  const gitDirty = !s.archived && typeof lt?.gitDirty === "number" && lt.gitDirty > 0 ? Math.floor(lt.gitDirty) : 0;
  const gitAhead = !s.archived && typeof lt?.gitAhead === "number" && lt.gitAhead > 0 ? Math.floor(lt.gitAhead) : 0;
  // A message after the turn that asked moves past the question.
  // Completed turns have no Inbox ID. Include the full text hash for
  // undated turns and to distinguish questions with the same preview.
  const turnKey = !s.archived && !live && lt?.endedWithQuestion
    ? `${s.id}/turn:${lt.updatedAt ?? ""}:${hashString(lt.text ?? "")}`
    : undefined;
  const waitingQuestion = turnKey !== undefined && !inboxStates.get(turnKey)?.done;

  if (!s.archived && pending > 0) {
    return { ...requestSummary(s, pending), gitDirty, gitAhead, waitingQuestion: false };
  }

  // A newer goal notification must not hide an unanswered question.
  let goal: string | undefined;
  if (!s.archived && s.meta.inbox?.length) {
    const items = sessionInbox(s);
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      const state = inboxStates.get(item.key);
      if (state?.done) continue;
      const msg = item.message;
      if (msg.kind === "goal_reached") goal ??= compactLine(msg.subject);
      else if (needsReply(item, state)) {
        const text = compactLine(msg.subject);
        return {
          statusLine: `${msg.kind === "blocked" ? "Blocked" : "Waiting on you"}: ${text}`,
          attention: { kind: msg.kind, text, triageKey: item.key, messageId: msg.id, createdAt: msg.createdAt },
          gitDirty, gitAhead, waitingQuestion: true,
        };
      }
    }
  }
  if (waitingQuestion) {
    const text = compactLine(lt?.text ?? "") || "Waiting for your reply";
    return { statusLine: text, attention: { kind: "question", text, triageKey: turnKey }, gitDirty, gitAhead, waitingQuestion };
  }
  if (goal) return { statusLine: `Done — ${goal}`, gitDirty, gitAhead, waitingQuestion };

  const blocked = blockedStart(s);
  if (blocked) return { statusLine: blocked.title, gitDirty, gitAhead, waitingQuestion: false };

  const notice = s.archived ? null : lifecycleNotice(s.meta);
  if (notice) {
    return { statusLine: `${notice.tone === "info" ? notice.title : "Error"}: ${compactLine(notice.text)}`, gitDirty, gitAhead, waitingQuestion: false };
  }

  const todos = sessionTodos(s.meta.todos);
  if (todos?.current && !s.archived) {
    return { statusLine: compactLine(todos.current), gitDirty, gitAhead, waitingQuestion };
  }
  if (todos && todos.total > 0 && todos.done === todos.total) {
    return { statusLine: `All ${todos.total} tasks completed`, gitDirty, gitAhead, waitingQuestion };
  }

  if (live) {
    return { statusLine: compactLine(live.mine ? `You: ${live.text}` : live.text), gitDirty, gitAhead, waitingQuestion };
  }
  if (lt?.text?.trim()) {
    return { statusLine: compactLine(lt.text), gitDirty, gitAhead, waitingQuestion };
  }

  return { statusLine: "", gitDirty, gitAhead, waitingQuestion };
}

// ---- time ---------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Compact relative time: "now", "5m", "3h", "2d", then "Mar 4" / "Mar 2024". */
export function formatAgo(ts: number, now: number): string {
  if (!ts) return "";
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  const d = new Date(ts);
  const n = new Date(now);
  const mon = MONTHS[d.getMonth()]!;
  return d.getFullYear() === n.getFullYear() ? `${mon} ${d.getDate()}` : `${mon} ${d.getFullYear()}`;
}

// ---- derivation ---------------------------------------------------------------

type Static = Pick<SessionView, "title" | "project" | "gitBranch" | "agent" | "runtime" | "machine" | "pod" | "parentId" | "search" | "pending">;

const NO_UNREAD: ReadonlyMap<string, string> = new Map();
const staticCache = new WeakMap<SessionItem, Static>();
// Session items and triage snapshots are immutable. Clock/presence ticks
// should not have to re-parse every task tree and Inbox entry.
const summaries = new WeakMap<SessionItem, { states: typeof NO_INBOX; value: ReturnType<typeof deriveSessionSummary> }>();

function summaryOf(s: SessionItem, pending: number, inbox: typeof NO_INBOX) {
  const states = s.meta.inbox?.length || s.meta.lastTurn?.endedWithQuestion ? inbox : NO_INBOX;
  const hit = summaries.get(s);
  if (hit?.states === states) return hit.value;
  const value = deriveSessionSummary(s, pending, states);
  summaries.set(s, { states, value });
  return value;
}

/** A usage limit says why nothing moves, so it replaces the last text; not what the user must act on. */
function withLimit(s: SessionItem, sum: ReturnType<typeof deriveSessionSummary>, status: SessionStatus, now: number): ReturnType<typeof deriveSessionSummary> {
  const at = pendingLimitReset(s, now);
  if (at === undefined || status === "thinking" || sum.attention || blockedStart(s) || s.meta.lifecycleState === "errored") return sum;
  return { ...sum, statusLine: limitResetLabel(at, now) };
}

function staticOf(s: SessionItem, machine: string): Static {
  const hit = staticCache.get(s);
  if (hit && hit.machine === machine) return hit;
  const m = s.meta;
  const title = s.undecryptable ? "Undecryptable session" : sessionTitle(m, s.id);
  const project = projectOf(m);
  const agent = agentOf(m.flavor);
  const runtime = runtimeOf(m);
  const st: Static = {
    title,
    project,
    gitBranch: m.gitBranch ?? "",
    agent,
    runtime,
    machine,
    pod: podStateOf(s),
    parentId: m.parentSessionId || undefined,
    pending: pendingRequests(s),
    search: [title, project, m.path, machine, agentLabel(agent), runtime === "kubernetes" ? "k8s kubernetes" : "local", m.gitBranch, m.lastTurn?.text, s.id]
      .filter(Boolean)
      .join("\n")
      .toLowerCase(),
  };
  staticCache.set(s, st);
  return st;
}

export function groupOf(status: SessionStatus, pending: number): SessionGroup {
  if (status === "archived") return "archived";
  if (pending > 0) return "attention";
  return status === "idle" ? "recent" : "active";
}

type Unreads = ReadonlyMap<string, string>;

/**
 * One session's row. Returns `prev` (its view so far) when nothing visible
 * changed, so whatever renders it can skip presence and clock ticks.
 */
export function deriveView(
  s: SessionItem,
  status: SessionStatus,
  machines: ReadonlyMap<string, MachineItem>,
  now: number,
  unread: Unreads = NO_UNREAD,
  order?: ListOrder,
  inboxStates: ReadonlyMap<string, InboxEntryState> = NO_INBOX,
  prev?: SessionView,
): SessionView {
  const mi = s.meta.machineId ? machines.get(s.meta.machineId) : undefined;
  const st = staticOf(s, mi ? machineName(mi.meta, mi.id) : (s.meta.host ?? ""));
  const badge = unread.get(s.id) ?? "";
  const activity = activityAt(s);
  const sum = withLimit(s, summaryOf(s, st.pending, inboxStates), status, now);
  const ago = status === "thinking" ? "now" : formatAgo(sum.attention?.createdAt ?? activity, now);
  const group = sum.attention ? "attention" : groupOf(status, st.pending);
  const placed = order ? order.place(s.id, activity, group, isBusy(status)) : { rank: activity, group };
  if (
    prev?.item === s &&
    prev.status === status &&
    prev.ago === ago &&
    prev.machine === st.machine &&
    prev.unread === badge &&
    prev.rank === placed.rank &&
    prev.group === placed.group &&
    prev.statusLine === sum.statusLine &&
    prev.gitDirty === sum.gitDirty &&
    prev.gitAhead === sum.gitAhead &&
    prev.attention?.messageId === sum.attention?.messageId &&
    prev.attention?.kind === sum.attention?.kind &&
    prev.waitingQuestion === sum.waitingQuestion
  ) {
    return prev;
  }
  return {
    id: s.id,
    item: s,
    ...st,
    ...sum,
    search: sum.statusLine ? `${st.search}\n${sum.statusLine.toLowerCase()}` : st.search,
    status,
    group: placed.group,
    lastActivity: activity,
    rank: placed.rank,
    ago,
    unread: badge,
  };
}

/** One-off views (a header, a test); the live list is SessionViews. */
export function deriveViews(
  items: readonly SessionItem[],
  statusOf: (s: SessionItem) => SessionStatus,
  machines: ReadonlyMap<string, MachineItem>,
  now: number,
  unread?: Unreads,
  order?: ListOrder,
  inboxStates?: ReadonlyMap<string, InboxEntryState>,
): SessionView[] {
  return items.map((s) => deriveView(s, statusOf(s), machines, now, unread, order, inboxStates));
}

// ---- stable order ---------------------------------------------------------------

/** A session quiet (and not mid-turn) this long moves up on its next message. */
export const SETTLE_QUIET_MS = 10 * 60_000;

interface Placed {
  rank: number;
  group: SessionGroup;
  /** Activity and busy-ness when last placed. */
  last: number;
  busy: boolean;
}

/**
 * Keeps the list from reshuffling on every message. A session ranks by when
 * its current burst of activity began, not by its newest message, so sessions
 * working side by side keep their places; one moves up only when it wakes from
 * a quiet spell (or is new). While held (pointer over the list, finger on it)
 * nothing already placed moves at all, rank or group; the moves land on release.
 * Per tab, in memory: a reload ranks by plain recency again.
 */
export class ListOrder {
  readonly held = new Store(false);
  private placed = new Map<string, Placed>();

  /** Explicit user actions can move this row even while the list is held. */
  forget(id: string): void {
    this.placed.delete(id);
  }

  place(id: string, activity: number, group: SessionGroup, busy: boolean): Placed {
    const e = this.placed.get(id);
    if (e && this.held.get()) return e;
    if (e && e.last === activity && e.group === group && e.busy === busy) return e;
    const woke = !e || (activity - e.last > SETTLE_QUIET_MS && !e.busy);
    const next: Placed = { rank: woke ? activity : e.rank, group, last: activity, busy };
    this.placed.set(id, next);
    return next;
  }
}

// ---- filtering & grouping -----------------------------------------------------

export interface SessionFilter {
  query?: string;
  agent?: string | null;
  runtime?: Runtime | null;
}

export function queryTokens(q: string | undefined): string[] {
  return (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

export function matches(v: SessionView, tokens: readonly string[], f: SessionFilter): boolean {
  if (f.agent && v.agent !== f.agent) return false;
  if (f.runtime && v.runtime !== f.runtime) return false;
  for (const t of tokens) if (!v.search.includes(t)) return false;
  return true;
}

export interface Entry {
  view: SessionView;
  /** Nesting depth under a parent shown in the same group (0..3). */
  depth: number;
}

export type Grouped = Record<SessionGroup, Entry[]>;

/** List order: newest rank first (see ListOrder), id as tie-break. */
export const byRank = (a: Pick<SessionView, "rank" | "id">, b: Pick<SessionView, "rank" | "id">) => b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const MAX_DEPTH = 3;

/** Sorted, with children placed right after their parent when both are in the list. */
export function nest(sorted: readonly SessionView[]): Entry[] {
  if (!sorted.some((v) => v.parentId)) return sorted.map((view) => ({ view, depth: 0 }));
  const ids = new Set(sorted.map((v) => v.id));
  const children = new Map<string, SessionView[]>();
  for (const v of sorted) {
    if (v.parentId && v.parentId !== v.id && ids.has(v.parentId)) {
      const list = children.get(v.parentId);
      if (list) list.push(v);
      else children.set(v.parentId, [v]);
    }
  }
  const out: Entry[] = [];
  const placed = new Set<string>();
  const place = (v: SessionView, depth: number) => {
    if (placed.has(v.id)) return;
    placed.add(v.id);
    out.push({ view: v, depth: Math.min(depth, MAX_DEPTH) });
    for (const c of children.get(v.id) ?? []) place(c, depth + 1);
  };
  for (const v of sorted) {
    const isChild = v.parentId && v.parentId !== v.id && ids.has(v.parentId);
    if (!isChild) place(v, 0);
  }
  // Parent cycles: nothing above was a root, place leftovers flat.
  for (const v of sorted) place(v, 0);
  return out;
}

export function groupViews(views: readonly SessionView[], f: SessionFilter = {}): Grouped {
  const tokens = queryTokens(f.query);
  const buckets: Record<SessionGroup, SessionView[]> = { attention: [], active: [], recent: [], archived: [] };
  for (const v of views) if (matches(v, tokens, f)) buckets[v.group].push(v);
  return {
    attention: nest(buckets.attention.sort(byRank)),
    active: nest(buckets.active.sort(byRank)),
    recent: nest(buckets.recent.sort(byRank)),
    archived: nest(buckets.archived.sort(byRank)),
  };
}

/** Agents and runtimes present in the list, most common first (filter options). */
export function facets(views: readonly SessionView[]): { agents: string[]; runtimes: Runtime[] } {
  const agents = new Map<string, number>();
  const runtimes = new Set<Runtime>();
  for (const v of views) {
    agents.set(v.agent, (agents.get(v.agent) ?? 0) + 1);
    runtimes.add(v.runtime);
  }
  return {
    agents: [...agents.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a]) => a),
    runtimes: (["local", "kubernetes"] as const).filter((r) => runtimes.has(r)),
  };
}

// ---- sections (sidebar organisation) -------------------------------------------

export type Grouping = "status" | "project";

export interface Section {
  key: string;
  label: string;
  /** Set for status sections (incl. the pinned attention/archived ones in project mode). */
  group?: SessionGroup;
  /** Set for project sections; rows under it drop the (redundant) project from their meta line. */
  project?: string;
  entries: Entry[];
  collapsible: boolean;
}

/** Last path segment of a project ("acme/web" → "web", "~/src/app" → "app"). */
export function projectName(project: string): string {
  const seg = project.replace(/\/+$/, "").split("/").at(-1) ?? "";
  return seg === "~" ? "Home" : seg || "No project";
}

const statusSection = (g: Grouped, group: SessionGroup): Section => ({ key: group, label: GROUP_LABEL[group], group, entries: g[group], collapsible: group === "archived" });

export function statusSections(g: Grouped): Section[] {
  return GROUP_ORDER.map((group) => statusSection(g, group));
}

/**
 * Live sessions (active + idle) split per project, busiest project first.
 * Approvals stay pinned on top and the archive stays one collapsed pile:
 * neither should hide inside a project.
 */
export function projectSections(g: Grouped): Section[] {
  const byProject = new Map<string, SessionView[]>();
  for (const e of [...g.active, ...g.recent]) {
    const list = byProject.get(e.view.project);
    if (list) list.push(e.view);
    else byProject.set(e.view.project, [e.view]);
  }
  const projects = [...byProject.entries()].map(([project, list]) => ({ project, list: list.sort(byRank) }));
  projects.sort((a, b) => b.list[0]!.rank - a.list[0]!.rank || a.project.localeCompare(b.project));
  return [
    statusSection(g, "attention"),
    ...projects.map(({ project, list }) => ({ key: `p:${project}`, label: projectName(project), project, entries: nest(list), collapsible: false })),
    statusSection(g, "archived"),
  ];
}

// ---- flat list (virtualized sidebar) -------------------------------------------

/** `members`: every session a folder or section lists or, closed, hides. */
export type ListRow =
  | { type: "header"; key: string; label: string; group?: SessionGroup | undefined; project?: string | undefined; count: number; collapsible: boolean; open: boolean; members?: readonly SessionView[] }
  | { type: "folders"; count: number }
  | { type: "folder"; id: string; name: string; anchor: string | null; depth: number; members: readonly SessionView[]; open: boolean }
  /** The strip under a parent: sums `members` (all descendants) and `archived` more that are listed
   * elsewhere; `hidden` are the members without a row. */
  | { type: "fleet"; parent: SessionView; members: readonly SessionView[]; hidden: readonly SessionView[]; archived: number; depth: number; open: boolean }
  /** `member`: listed under the parent that started it, on one line if `slim`; `vague`: its title says nothing (see fleet.ts). */
  | { type: "session"; view: SessionView; depth: number; inProject: boolean; member?: boolean; slim?: boolean; vague?: boolean };

/** Headers + rows; empty sections are skipped and collapsible ones only emit rows when open. */
export function flattenSections(sections: readonly Section[], opts: { archivedOpen: boolean }): ListRow[] {
  const out: ListRow[] = [];
  for (const s of sections) {
    if (s.entries.length === 0) continue;
    const open = !s.collapsible || opts.archivedOpen;
    out.push({ type: "header", key: s.key, label: s.label, group: s.group, project: s.project, count: s.entries.length, collapsible: s.collapsible, open });
    if (open) for (const e of s.entries) out.push({ type: "session", view: e.view, depth: e.depth, inProject: s.project !== undefined });
  }
  return out;
}

/** The rows above the archive, for a list that does not know all of it: a count
 * of the few archived sessions it has would read as the total. */
export function withoutArchive(rows: ListRow[]): ListRow[] {
  const at = rows.findIndex((r) => r.type === "header" && r.group === "archived");
  return at < 0 ? rows : rows.slice(0, at);
}

/** The agent most sessions use; avatars only badge the others. */
export function dominantAgent(views: readonly SessionView[]): string | undefined {
  return facets(views).agents[0];
}

// ---- identity -------------------------------------------------------------------

/** FNV-1a plus murmur3's finalizer (FNV alone clusters on small moduli):
 * tiny, stable string hash for generated avatars. Changing it re-skins every avatar. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// ---- machines -------------------------------------------------------------------

/** Online: active, and seen within MACHINE_PRESENCE_MS. */
export function isMachineOnline(m: MachineItem, now: number): boolean {
  return m.active && now - m.activeAt < MACHINE_PRESENCE_MS;
}


/** Status words for a session; a pending approval blocks the agent, so it outranks "thinking". */
export function statusText(v: Pick<SessionView, "status" | "pending" | "attention"> & { pod?: PodState | undefined }): string {
  if (v.pod === "blocked" && !v.pending) return "Retrying";
  if (!v.pending || v.status === "archived") return STATUS_LABEL[v.status];
  return v.attention?.kind === "question" ? "Needs reply" : "Needs approval";
}

/** Secondary line for a session: project, then where it runs: the machine
 * for local runs, "K8s" for Kubernetes (whichever pod hosts it). Under a
 * project header the project is implied, so the branch takes its place. */
export function metaLine(v: Pick<SessionView, "project" | "runtime" | "machine"> & { gitBranch?: string }, opts?: { inProject?: boolean }): string {
  const lead = opts?.inProject ? v.gitBranch : v.project;
  return [lead, v.runtime === "kubernetes" ? "K8s" : v.machine].filter(Boolean).join(" · ");
}

/** Whether the session still has a process its daemon can stop. */
export function isLiveSession(s: SessionItem): boolean {
  return !s.archived && s.active && !!s.meta.machineId;
}
