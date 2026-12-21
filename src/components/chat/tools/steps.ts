// One-line descriptions of a run of steps ("Ran 3 commands, edited 2 files")
// and of what a run or a sub-agent is doing right now. The questions asked on
// every new row (live turn, running agents, jobs, plan) keep their answer per
// block, so they cost what changed, not the length of the chat.
import { isAgent, needsUser, perBlock, type Block, type StepBlock, type ToolBlock } from "@/lib/sync/chat";
import { agentStatus, firstLine, inBackground, patchChanges, toolPath } from "./format";
import { titleOf, viewForCall } from "./registry";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function mcpTotal(byServer: ReadonlyMap<string, number>): [number, string] {
  let n = 0;
  for (const c of byServer.values()) n += c;
  const server = byServer.size === 1 ? [...byServer.keys()][0]! : "MCP";
  return [n, plural(n, `${server} call`)];
}

/** What some steps did, countable across runs. */
interface Tally {
  shell: number;
  read: number;
  search: number;
  web: number;
  other: number;
  thoughts: number;
  failed: number;
  plan: boolean;
  /** Paths, so a file edited twice counts once. */
  edited: Set<string>;
  /** Calls by MCP server. */
  mcp: Map<string, number>;
}

const newTally = (): Tally => ({ shell: 0, read: 0, search: 0, web: 0, other: 0, thoughts: 0, failed: 0, plan: false, edited: new Set(), mcp: new Map() });

type Steps = Extract<Block, { type: "steps" }>;

const tallyOf = perBlock((b: StepBlock | Steps): Tally => {
  if (b.type === "steps") return tally(b.items);
  const t = newTally();
  if (b.type === "thinking") {
    t.thoughts = 1;
    return t;
  }
  if (b.result?.isError) t.failed = 1;
  const v = viewForCall(b);
  if (v.kind === "edit") {
    const changes = patchChanges(b.input);
    if (changes.length > 0) for (const c of changes) t.edited.add(c.path);
    else t.edited.add(toolPath(b.input) ?? b.id);
  } else if (v.kind === "mcp") t.mcp.set(v.chip?.(b) ?? "MCP", 1);
  else if (v.kind === "plan") t.plan = true;
  else t[v.kind] = v.kind === "read" ? (v.fileCount ?? 1) : 1;
  return t;
});

function tally(items: readonly (StepBlock | Steps)[]): Tally {
  const t = newTally();
  for (const b of items) {
    const u = tallyOf(b);
    for (const k of ["shell", "read", "search", "web", "other", "thoughts", "failed"] as const) t[k] += u[k];
    if (u.plan) t.plan = true;
    for (const p of u.edited) t.edited.add(p);
    for (const [server, n] of u.mcp) t.mcp.set(server, (t.mcp.get(server) ?? 0) + n);
  }
  return t;
}

export const stepsSummary = (items: readonly StepBlock[]): string => describe(tally(items));

function describe({ edited, mcp, plan, thoughts, ...counts }: Tally): string {
  // Biggest first: the summary is cut to the line, so lead with what dominates.
  const weighted: [number, string][] = [
    [counts.shell, `ran ${plural(counts.shell, "command")}`],
    [counts.read, `read ${plural(counts.read, "file")}`],
    [counts.search, plural(counts.search, "search", "searches")],
    [edited.size, `edited ${plural(edited.size, "file")}`],
    // One server reads as "3 loki calls"; several fold into "3 MCP calls".
    mcpTotal(mcp),
    [counts.web, plural(counts.web, "web lookup")],
    [counts.other, plural(counts.other, "tool call")],
  ];
  const parts = weighted
    .filter(([n]) => n > 0)
    .sort((a, b) => b[0] - a[0])
    .map(([, s]) => s);
  // The plan is pinned above the composer; only say so when it is all there is.
  if (plan && parts.length === 0) parts.push("updated the plan");
  if (parts.length === 0) return thoughts ? `Thought ${thoughts === 1 ? "once" : `${thoughts} times`}` : "";
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Running calls (no result yet) in a run, latest last. */
export const runningSteps = (items: readonly StepBlock[]): ToolBlock[] =>
  items.filter((b): b is ToolBlock => b.type === "tool" && !b.result);

export const failedSteps = (items: readonly StepBlock[]): number =>
  items.filter((b) => b.type === "tool" && b.result?.isError).length;

/** "Bash · Run auth tests": title and one-line summary of a call. */
export function stepLabel(b: ToolBlock): { title: string; summary: string } {
  const v = viewForCall(b);
  return { title: titleOf(v, b), summary: v.summary?.(b) ?? "" };
}

/** The newest call still running in a block, a running sub-agent's included. */
const runningAt = perBlock((c: Block): ToolBlock | undefined => {
  if (c.type === "steps") return runningSteps(c.items).at(-1);
  if (c.type !== "tool") return undefined;
  // A Workflow agent has no result even once it ended or while queued.
  if (c.children.length === 0) return !c.result && (!c.task || agentStatus(c) === "running") ? c : undefined;
  return agentStatus(c) === "running" ? runningIn(c.children) : undefined;
});

function runningIn(blocks: readonly Block[]): ToolBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const r = runningAt(blocks[i]!);
    if (r) return r;
  }
  return undefined;
}

/** What a sub-agent is doing now (a running call, else its latest step or
 * words), for its card. */
export function latestActivity(children: readonly Block[]): { kind: "tool"; b: ToolBlock } | { kind: "text"; text: string } | undefined {
  const running = runningIn(children);
  if (running) return { kind: "tool", b: running };
  for (let i = children.length - 1; i >= 0; i--) {
    const c = children[i]!;
    // A nested agent still at work speaks for itself; a finished one is a step.
    if (c.type === "tool") return c.children.length > 0 && agentStatus(c) === "running" ? (latestActivity(c.children) ?? { kind: "tool", b: c }) : { kind: "tool", b: c };
    if (c.type === "steps") {
      const last = c.items.at(-1)!;
      if (last.type === "tool") return { kind: "tool", b: last };
      return { kind: "text", text: firstLine(last.text, 140) };
    }
    if (c.type === "text") return { kind: "text", text: firstLine(c.text, 140) };
    if (c.type === "thinking") return { kind: "text", text: firstLine(c.text, 140) };
  }
  return undefined;
}

const TODO_TOOLS = new Set(["TodoWrite", "todo_write", "update_plan", "update_steps"]);

/** The newest main-thread todo call (sub-agents keep their own lists). */
export function latestPlan(blocks: readonly Block[]): ToolBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.type === "tool" && TODO_TOOLS.has(b.name)) return b;
    if (b.type === "steps" || b.type === "work") {
      const hit = planIn(b);
      if (hit) return hit;
    }
  }
  return undefined;
}
const planIn = perBlock((b: Extract<Block, { type: "steps" | "work" }>) => latestPlan(b.items));

/** What a folded turn did: its steps (agents counted apart), for the line. */
export function workSummary(items: readonly Block[]): { summary: string; failed: number } {
  const isStep = (b: Block): b is StepBlock | Steps => b.type === "steps" || b.type === "thinking" || (b.type === "tool" && !isAgent(b));
  const steps = tally(items.filter(isStep));
  const agents = items.filter((b) => b.type === "tool" && isAgent(b)).length;
  const parts = [describe(steps), agents && `${agents} ${agents === 1 ? "agent" : "agents"}`].filter(Boolean) as string[];
  const s = parts.join(", ");
  return { summary: s.charAt(0).toLowerCase() + s.slice(1), failed: steps.failed };
}

/** What the live turn is doing now, for the working row. */
export interface LiveActivity {
  kind: "tool" | "waiting" | "writing" | "thinking";
  label: string;
  /** When the running call started (kind "tool"). */
  since?: number | undefined;
  /** Newest timestamp seen in the turn: how fresh its progress is. */
  lastAt?: number | undefined;
  /** Calls and thoughts so far, sub-agents' own steps included. */
  steps: number;
  /** Sub-agents still at work. */
  agents: number;
  /** "ran 3 commands, read 2 files, 1 agent", for the row's tooltip. */
  summary: string;
}

/** What a block adds to the live turn's progress. */
interface Progress {
  steps: number;
  agents: number;
  lastAt: number | undefined;
  waiting: boolean;
}

const latest = (...ts: (number | undefined)[]) => ts.reduce((a, t) => (t !== undefined && (a === undefined || t > a) ? t : a), undefined);

function progress(blocks: readonly Block[]): Progress {
  const p: Progress = { steps: 0, agents: 0, lastAt: undefined, waiting: false };
  for (const b of blocks) {
    const q = progressOf(b);
    p.steps += q.steps;
    p.agents += q.agents;
    p.lastAt = latest(p.lastAt, q.lastAt);
    p.waiting ||= q.waiting;
  }
  return p;
}

const progressOf = perBlock((b: Block): Progress => {
  if (b.type === "steps") return progress(b.items);
  const p: Progress = { steps: b.type === "thinking" ? 1 : 0, agents: 0, lastAt: "at" in b ? b.at : undefined, waiting: needsUser(b) };
  if (b.type !== "tool") return p;
  p.lastAt = latest(b.at, b.result?.at, b.task?.at);
  if (!isAgent(b)) return { ...p, steps: 1 };
  const own = agentStatus(b) === "running" && !agentGroup(b) ? 1 : 0;
  const c = progress(b.children);
  return { steps: c.steps, agents: c.agents + own, lastAt: latest(p.lastAt, c.lastAt), waiting: p.waiting || c.waiting };
});

/** The live turn (everything after the last user message), read for the
 * working row: a running call, else waiting on the user, else writing or
 * thinking. Pure; call it once per blocks change. */
export function liveActivity(blocks: readonly Block[]): LiveActivity {
  const turn = blocks.slice(blocks.findLastIndex((b) => b.type === "user") + 1);
  const { waiting, ...counts } = progress(turn);
  const base = { ...counts, summary: workSummary(turn).summary };
  if (waiting) return { ...base, kind: "waiting", label: "Waiting for you" };
  const running = runningIn(turn);
  if (running) {
    const { title, summary } = stepLabel(running);
    return { ...base, kind: "tool", label: summary ? `${title} · ${summary}` : title, since: running.at };
  }
  const last = turn.at(-1);
  if (last?.type === "text" && last.streaming) return { ...base, kind: "writing", label: "Writing reply" };
  return { ...base, kind: "thinking", label: "Thinking" };
}

/** Shell jobs still running in the background anywhere in the session
 * (they outlive their turn), oldest first. */
export const backgroundJobs = (blocks: readonly Block[]): ToolBlock[] => collect(blocks, jobsAt);

/** Plain calls are cheaper to look at than to remember. */
const jobsAt = (b: Block): readonly ToolBlock[] => (b.type === "tool" && b.children.length === 0 ? (inBackground(b) ? [b] : NONE) : jobsIn(b));

const jobsIn = perBlock((b: Block): readonly ToolBlock[] =>
  b.type === "steps" || b.type === "work" ? collect(b.items, jobsAt) : b.type === "tool" ? collect(b.children, jobsAt) : NONE,
);

/** Shared: nearly every block has nothing to report. */
const NONE: never[] = [];

/** `of` for every block, joined. */
function collect<T>(blocks: readonly Block[], of: (b: Block) => readonly T[]): T[] {
  let out: T[] = NONE;
  for (const b of blocks) {
    if (b.type !== "tool" && b.type !== "steps" && b.type !== "work") continue;
    const found = of(b);
    if (found.length > 0) out = [...out, ...found];
  }
  return out;
}

/** A running Workflow whose agents are running under it: their group, not
 * one more agent. */
export const agentGroup = (b: ToolBlock): boolean =>
  b.name === "Workflow" && b.children.some((c) => c.type === "tool" && agentStatus(c) === "running");

export interface RunningAgent {
  b: ToolBlock;
  /** How many running agents it sits under. */
  depth: number;
}

/** Sub-agents still running anywhere in the loaded chat, in transcript order. */
export const runningAgents = (blocks: readonly Block[]): RunningAgent[] => collect(blocks, agentsIn);

const agentsIn = perBlock((b: Block): readonly RunningAgent[] => {
  if (b.type === "work") return collect(b.items, agentsIn);
  if (b.type !== "tool" || !isAgent(b)) return NONE;
  const inner = collect(b.children, agentsIn);
  if (agentStatus(b) !== "running") return inner;
  return [{ b, depth: 0 }, ...inner.map((a) => ({ ...a, depth: a.depth + 1 }))];
});
