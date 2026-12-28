// Chat state for one session: durable rows (deduped by id and seq), optimistic
// sends (keyed by localId), and ephemeral stream previews (keyed by streamId).
// ChatViewer folds it into a render tree with tool results merged into their
// calls and child-agent activity nested under its Agent anchor. It keeps up
// with a growing chat by folding in only what is new; blocks that did not
// change keep their identity, and a rendered block is never mutated.
import type { AgentState } from "./decode";
import type { AgentMetadata, Item, Normalized, Placed, WorkflowAgent } from "./normalize";
import type { SignInRequest } from "./signIn";

export interface ChatMessage {
  id: string;
  seq: number;
  localId?: string | undefined;
  createdAt: number;
  norm: Normalized;
}

export interface Pending {
  localId: string;
  text: string;
  /** Attached images as data: URLs. */
  images?: string[] | undefined;
  createdAt: number;
  failed?: boolean;
}

export interface Preview {
  streamId: string;
  text: string;
  parent?: string | undefined;
  at: number;
  /** Counter of the last body applied; none from agents that send only snapshots. */
  n?: number | undefined;
}

export interface ChatState {
  /** Sorted by seq ascending. */
  messages: ChatMessage[];
  /** Ids of `messages`. Appending extends this set in place and hands it to
   * the new state, so only the newest state may read it: use idsOf(). */
  ids: Set<string>;
  maxSeq: number;
  pending: Pending[];
  previews: ReadonlyMap<string, Preview>;
  /** streamIds whose final row has landed: previews for them are ignored. */
  finalStreams: ReadonlySet<string>;
}

export const MAX_PREVIEWS = 32;
export const MAX_PREVIEW_BYTES = 256 * 1024;

export const emptyChat: ChatState = {
  messages: [],
  ids: new Set(),
  maxSeq: 0,
  pending: [],
  previews: new Map(),
  finalStreams: new Set(),
};

export const acpPreviewId = (parent?: string): string => (parent ? `acp:${parent}` : "acp");

/** The ids of a state's messages. A state that was appended to gave its set
 * away (it holds more ids than the state has messages) and needs a new one. */
const idsOf = (s: ChatState): Set<string> =>
  s.messages.length > 0 && s.ids.size === s.messages.length ? s.ids : new Set(s.messages.map((m) => m.id));

function streamIdsOf(m: ChatMessage): string[] {
  return m.norm.items.flatMap((i) => (i.kind === "text" && i.streamId ? [i.streamId] : []));
}

export function addMessages(state: ChatState, incoming: ChatMessage[]): ChatState {
  const ids = idsOf(state);
  if (incoming.every((m) => ids.has(m.id))) return state;
  // Live rows normally append in order. Only backfill and overlapping
  // pages need an index of previous sequences and a sort.
  const append = incoming.every((m, i) => m.seq > (i ? incoming[i - 1]!.seq : state.maxSeq));
  const seqs = append ? undefined : new Set(state.messages.map((m) => m.seq));
  const fresh = incoming.filter((m) => {
    if (ids.has(m.id) || seqs?.has(m.seq)) return false;
    ids.add(m.id);
    seqs?.add(m.seq);
    return true;
  });
  if (!fresh.length) return state;
  let { maxSeq, pending, previews, finalStreams } = state;
  const drop = (streamId: string) => {
    if (!previews.has(streamId)) return;
    const next = new Map(previews);
    next.delete(streamId);
    previews = next;
  };
  const landed = new Set<string>();
  const finals: string[] = [];
  for (const m of fresh) {
    maxSeq = Math.max(maxSeq, m.seq);
    if (m.localId) landed.add(m.localId);
    for (const sid of streamIdsOf(m)) {
      finals.push(sid);
      drop(sid);
    }
    if (m.norm.role === "agent") {
      for (const item of m.norm.items) {
        if (item.kind === "text" || item.kind === "tool-call") drop(acpPreviewId(item.parent));
      }
    }
  }
  if (finals.length) {
    const next = new Set(finalStreams);
    for (const sid of finals) next.add(sid);
    finalStreams = next;
  }
  if (pending.some((p) => landed.has(p.localId))) pending = pending.filter((p) => !landed.has(p.localId));
  const messages = state.messages.concat(fresh);
  if (!append) messages.sort((a, b) => a.seq - b.seq);
  return { messages, ids, maxSeq, pending, previews, finalStreams };
}

export function addPending(state: ChatState, p: Pending): ChatState {
  return { ...state, pending: [...state.pending.filter((x) => x.localId !== p.localId), p] };
}

export function failPending(state: ChatState, localId: string): ChatState {
  return { ...state, pending: state.pending.map((p) => (p.localId === localId ? { ...p, failed: true } : p)) };
}

/** Applies a decrypted `message-stream` snapshot (full text so far). */
export function addPreview(state: ChatState, p: Preview): ChatState {
  if (state.finalStreams.has(p.streamId)) return state;
  if (!p.text || p.text.length > MAX_PREVIEW_BYTES) return state;
  const prev = state.previews.get(p.streamId);
  // Unnumbered snapshots may overtake each other: only a longer one is news.
  if (prev && p.n === undefined && p.text.length <= prev.text.length) return state;
  if (!prev && state.previews.size >= MAX_PREVIEWS) return state;
  const previews = new Map(state.previews);
  previews.set(p.streamId, p);
  return { ...state, previews };
}

/** Appends a `message-stream` delta. One that does not follow the text shown is
 * dropped; the agent sends a snapshot again within seconds. */
export function extendPreview(state: ChatState, streamId: string, n: number, delta: string, at: number): ChatState {
  const prev = state.previews.get(streamId);
  return prev?.n !== undefined && n === prev.n + 1 ? addPreview(state, { ...prev, text: prev.text + delta, n, at }) : state;
}

/** A session went `ready`/stopped: previews that never finalised are stale. */
export function clearPreviews(state: ChatState): ChatState {
  return state.previews.size === 0 ? state : { ...state, previews: new Map() };
}

// ---- view -----------------------------------------------------------------

export type PermissionView =
  | { status: "pending" }
  | { status: string; decision?: string | undefined; reason?: string | undefined };

export interface ToolResult {
  output: unknown;
  isError: boolean;
  /** Reported terminal status (`completed`, `failed`, `unknown`, …). */
  status?: string | undefined;
  /** createdAt of the row that settled the call. */
  at?: number | undefined;
  /** A background launch receipt: the agent is still running. */
  async?: true;
  /** No result ever came: the turn ended or the session stopped working
   * (e.g. its Pod died) while the call was open. Synthesised by settleOpen(). */
  interrupted?: true;
}

/** Latest lifecycle report of a background agent. */
export interface TaskState {
  status: string;
  summary?: string | undefined;
  /** The task's description: names the agent when its spawn row is older
   * than the loaded history. */
  title?: string | undefined;
  /** What a Workflow agent is doing now. */
  activity?: string | undefined;
  at: number;
}

export interface ToolBlock {
  type: "tool";
  key: string;
  id: string;
  name: string;
  input: unknown;
  /** Perplexity Computer step title. Display only, never a path to fetch. */
  computerTitle?: string;
  result?: ToolResult;
  permission?: PermissionView;
  children: Block[];
  /** Latest child-thread snapshot for Agent anchors (never coordinator defaults). */
  agentMetadata?: AgentMetadata | undefined;
  /** createdAt of the call row. */
  at?: number | undefined;
  /** Placeholder for children or a result whose call has not arrived. */
  synthetic?: boolean;
  /** Background-agent lifecycle (Claude task_* events). */
  task?: TaskState | undefined;
  /** Claude workflow run on the parent, transcript address on each child. */
  runId?: string;
  transcript?: { runId: string; agentId: string };
  /** The agent's own first user row, when the call input has no prompt. */
  prompt?: string | undefined;
}

/** Task statuses that end a background agent or shell job. */
export const TASK_TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "killed", "cancelled", "canceled"]);

export type Block =
  | { type: "user"; key: string; text: string; images?: string[] | undefined; /** Paths in the session. */ imageFiles?: string[] | undefined; pending?: "sending" | "failed"; at?: number | undefined }
  | { type: "text"; key: string; text: string; streaming?: boolean; at?: number | undefined; model?: string | undefined }
  | { type: "thinking"; key: string; text: string; at?: number | undefined }
  | { type: "event"; key: string; text: string; at?: number | undefined }
  | { type: "unknown"; key: string; label: string }
  /** The thread's agent rows switched model (a user switch or a fallback). */
  | { type: "model"; key: string; from: string; to: string; at?: number | undefined }
  | ToolBlock
  /** A run of plain tool calls and thinking, shown as one collapsible line. */
  | { type: "steps"; key: string; items: StepBlock[] }
  /** A finished turn's working (narration, steps, agents) before its final
   * reply, folded into one line. `from`/`to` bound the turn. */
  | { type: "work"; key: string; items: Block[]; from?: number | undefined; to?: number | undefined }
  /** Local-day separator before the first top-level block of each day. */
  | { type: "day"; key: string; at: number }
  | { type: "permission"; key: string; id: string; tool: string; input: unknown }
  /** The agent waits for a sign-in; `settled` once the agent spoke again
   * (signed in, failed, or a newer request replaced it). */
  | { type: "sign-in"; key: string; request: SignInRequest; at?: number | undefined; settled?: boolean };

export interface ChatView {
  blocks: Block[];
  /** True while the last durable agent row is not `ready`. */
  turnOpen: boolean;
}

export const AGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task", "Workflow"]);
/** Calls that ask the user something: not folded while unanswered. */
const ASKING_TOOLS: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode", "exit_plan_mode"]);

export type StepBlock = ToolBlock | Extract<Block, { type: "thinking" }>;

/** A sub-agent anchor (rendered as its own card, never folded). */
export const isAgent = (b: ToolBlock): boolean => AGENT_TOOLS.has(b.name) || b.children.length > 0;

const isStep = (b: Block): b is StepBlock =>
  b.type === "thinking" || (b.type === "tool" && !isAgent(b) && !(ASKING_TOOLS.has(b.name) && !b.result) && b.permission?.status !== "pending");

/** The call with this id anywhere in a view (agents nest, runs fold). */
export function findTool(blocks: readonly Block[], id: string): ToolBlock | undefined {
  for (const b of blocks) {
    const hit =
      b.type === "tool" ? (b.id === id ? b : findTool(b.children, id)) : b.type === "steps" || b.type === "work" ? findTool(b.items, id) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

export const blockTime = (b: Block): number | undefined =>
  b.type === "steps" || b.type === "work" ? (b.items[0] ? blockTime(b.items[0]) : undefined) : "at" in b ? b.at : undefined;

/** Blocks a finished turn must not hide: they still wait for the user. */
export const needsUser = (b: Block): boolean =>
  b.type === "permission" ||
  (b.type === "sign-in" && !b.settled) || (b.type === "tool" && (b.permission?.status === "pending" || (ASKING_TOOLS.has(b.name) && !b.result)));

/** Lines that may trail a reply without being work (e.g. "Context compacted"). */
const QUIET = new Set<Block["type"]>(["event", "unknown", "day"]);

/** Folds a finished agent turn: everything between the user's message and
 * the final reply (the trailing text) becomes one `work` block, except what
 * waits for the user. */
function foldTurn(seg: Block[], since: number | undefined): Block[] {
  // The reply: the last run of text, when only quiet lines follow it.
  let last = seg.length - 1;
  while (last >= 0 && QUIET.has(seg[last]!.type)) last--;
  let start = last + 1;
  while (start > 0 && seg[start - 1]!.type === "text") start--;
  if (start > last) start = seg.length; // ended on work: no reply to keep
  const work: Block[] = [];
  const keep: Block[] = [];
  // Model switches stay visible too; one before any work stays above it.
  const lead: Block[] = [];
  for (const b of seg.slice(0, start)) {
    if (b.type === "model" && work.length === 0) lead.push(b);
    else (needsUser(b) || b.type === "model" ? keep : work).push(b);
  }
  if (work.length < 2) return seg;
  const reply = seg[start];
  const lastWork = work[work.length - 1]!;
  const to = (reply ? blockTime(reply) : undefined) ?? (lastWork.type === "tool" ? (lastWork.result?.at ?? lastWork.at) : blockTime(lastWork));
  return [...lead, { type: "work", key: `work:${work[0]!.key}`, items: work, from: since ?? blockTime(work[0]!), to }, ...keep, ...seg.slice(start)];
}

/** A local day: `from` <= t < `to`. */
interface Day {
  key: string;
  from: number;
  to: number;
}

function dayOf(t: number): Day {
  const d = new Date(t);
  const [y, m, n] = [d.getFullYear(), d.getMonth(), d.getDate()];
  return { key: `${y}-${m + 1}-${n}`, from: new Date(y, m, n).getTime(), to: new Date(y, m, n + 1).getTime() };
}

/** Inserts a `day` block before the first top-level block of each local day,
 * given the day the rows above ended on. */
function withDays(blocks: readonly Block[], day: Day | undefined): { rows: Block[]; day: Day | undefined } {
  const rows: Block[] = [];
  for (const b of blocks) {
    const t = blockTime(b);
    if (t !== undefined && t > 0 && !(day && t >= day.from && t < day.to)) {
      day = dayOf(t);
      rows.push({ type: "day", key: `day:${day.key}`, at: t });
    }
    rows.push(b);
  }
  return { rows, day };
}

/** Whether a call can still be running in the background after its turn:
 * a background agent's launch receipt or live task report. */
const backgroundLive = (t: ToolBlock): boolean => !!t.result?.async || (!!t.task && !TASK_TERMINAL.has(t.task.status));

/** A call being folded. `call` is private to the fold and mutated by later
 * rows; `out` is what the transcript shows, dropped whenever it is stale. */
interface ToolNode {
  call: ToolBlock;
  /** Its child-thread activity, once there is any. */
  thread?: Thread;
  /** Where it sits. */
  home: Thread;
  index: number;
  /** createdAt of the `ready` that ended its turn while it had no result. */
  ended?: number;
  out?: StepBlock | undefined;
}

type Entry = Exclude<Block, ToolBlock> | ToolNode;

/** Consecutive entries of one thread (an agent's children, or the main
 * thread between two user messages) and their rendering. */
interface Thread {
  owner?: ToolNode;
  entries: Entry[];
  /** Rendered entries that changed since. */
  changed: Set<number>;
  /** How many entries are rendered, and whether as part of a live background agent. */
  done: number;
  background: boolean;
  /** The rendering, runs of steps folded: out[g] starts at entry starts[g]. */
  out: Block[];
  starts: number[];
}

const NO_CHILDREN: Block[] = [];
const newThread = (owner?: ToolNode): Thread => ({ owner, entries: [], changed: new Set(), done: 0, background: false, out: [], starts: [] });

/** One user message and the agent's work after it. `rows` caches its part of
 * the transcript for the inputs next to it. */
interface Turn {
  user?: Extract<Block, { type: "user" }>;
  thread: Thread;
  body?: Block[];
  live?: boolean;
  dayBefore?: string | undefined;
  rows?: Block[];
  day?: Day | undefined;
}

/** The last index whose start is <= i. */
function groupAt(starts: readonly number[], i: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= i) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Appended text of the growing replies: durable rows replace them. */
const previewBlock = (p: Preview): Block => ({ type: "text", key: `stream:${p.streamId}`, text: p.text, streaming: true, at: p.at });

/** Folds one chat into its render tree and keeps it current.
 *
 * view() may be called with any state, in any order: rows appended since the
 * last call are folded in, anything else (older history paged in, a filled
 * gap, another chat) starts over. Both give the same tree; the incremental
 * path costs what changed, not the length of the chat. Permissions, previews,
 * queued sends and calls that will never finish are laid over the folded rows
 * at render time, because they can go away again. */
export class ChatViewer {
  private turns: Turn[] = [{ thread: newThread() }];
  private tools = new Map<string, ToolNode>();
  /** Calls without a result; `halted` closes them. */
  private open = new Set<ToolNode>();
  /** Calls to check at the next turn boundary; each needs it only once. */
  private turnTools: ToolNode[] = [];
  /** Background agents by the task id of their launch receipt. */
  private tasks = new Map<string, ToolNode>();
  /** Workflow agents by block id. */
  private workflow = new Map<string, ToolNode>();
  /** Last model seen per thread ("" is the main thread, else the anchor id). */
  private models = new Map<string, string>();
  /** Sign-in requests nothing on the main thread has followed yet. */
  private signIns: { thread: Thread; index: number; block: Extract<Block, { type: "sign-in" }> }[] = [];
  private turnOpen = false;
  private folded = 0;
  private lastFolded: ChatMessage | undefined;

  private halted = false;
  private agentState: AgentState = {};
  private permissions = new Map<string, PermissionView>();
  /** Every open request as its own card, for those whose call is not here. */
  private requests: Extract<Block, { type: "permission" }>[] = [];
  private previews: ChatState["previews"] = emptyChat.previews;
  private mainPreviews: Block[] = [];
  private childPreviews = new Map<string, Block[]>();
  /** Sends not landed yet, as turns of their own. */
  private pending: readonly Pending[] = emptyChat.pending;
  private queued: Turn[] = [];
  private state: ChatState | undefined;
  private last: ChatView = { blocks: [], turnOpen: false };

  /** "agent": the plain blocks of an agent's own transcript, nothing folded. */
  constructor(private readonly layout: "chat" | "agent" = "chat", private readonly flavor?: string) {}

  /** `halted`: the session is known not to be working right now, so nothing
   * outside a background agent can still be running. */
  view(state: ChatState, agentState: AgentState, halted = false): ChatView {
    if (state === this.state && agentState === this.agentState && halted === this.halted) return this.last;
    if (state.messages[this.folded - 1] !== this.lastFolded) this.reset();
    this.state = state;
    for (; this.folded < state.messages.length; this.folded++) this.fold(state.messages[this.folded]!);
    this.lastFolded = state.messages[this.folded - 1];
    this.overlay(state, agentState, halted);
    const blocks = this.assemble();
    const same = blocks.length === this.last.blocks.length && blocks.every((b, i) => b === this.last.blocks[i]);
    if (!same || this.turnOpen !== this.last.turnOpen) this.last = { blocks: same ? this.last.blocks : blocks, turnOpen: this.turnOpen };
    return this.last;
  }

  private reset(): void {
    Object.assign(this, new ChatViewer(this.layout, this.flavor));
  }

  // ---- folding rows ----

  /** Marks a call's rendering stale, and that of every agent around it. A
   * stale call's agents are stale already. */
  private touch(n: ToolNode | undefined): void {
    for (; n?.out; n = n.home.owner) {
      n.out = undefined;
      n.home.changed.add(n.index);
    }
  }

  /** Appends to an agent's thread, or to the main one. */
  private push(parent: ToolNode | undefined, e: Entry): void {
    if (!parent) {
      if (!("call" in e) && e.type === "user") {
        this.turns.push({ user: e, thread: newThread() });
        return;
      }
      // A sign-in request is answered once the agent speaks again: the gate
      // reports success or failure, or posts a newer request.
      if ("call" in e || e.type === "text" || e.type === "sign-in") {
        this.settleSignIns(true);
        this.signIns = [];
      }
    }
    const to = parent ? (parent.thread ??= newThread(parent)) : this.turns.at(-1)!.thread;
    if ("call" in e) {
      e.home = to;
      e.index = to.entries.length;
    } else if (!parent && e.type === "sign-in") this.signIns.push({ thread: to, index: to.entries.length, block: e });
    to.entries.push(e);
    this.touch(parent);
  }

  private settleSignIns(settled: boolean): void {
    for (const { thread, index, block } of this.signIns) {
      if ((thread.entries[index] !== block) === settled) continue;
      thread.entries[index] = settled ? { ...block, settled } : block;
      thread.changed.add(index);
    }
  }

  private addTool(parent: ToolNode | undefined, call: ToolBlock): ToolNode {
    const n: ToolNode = { call, home: this.turns[0]!.thread, index: 0 }; // placed by push()
    this.open.add(n);
    this.push(parent, n);
    return n;
  }

  private anchor(id: string, at: number): ToolNode {
    let t = this.tools.get(id);
    if (!t) {
      // A child row arrived before its spawn row: open the anchor now so the
      // child never overlays the parent chat; the real call fills it in.
      t = this.addTool(undefined, { type: "tool", key: `anchor:${id}`, id, name: "Agent", input: undefined, children: NO_CHILDREN, at, synthetic: true });
      this.tools.set(id, t);
      this.turnTools.push(t);
    }
    return t;
  }

  private fold(m: ChatMessage): void {
    const model = m.norm.model;
    if (model) {
      const parent = (m.norm.items as Placed[]).find((i) => i.parent)?.parent;
      const thread = parent ?? "";
      const prev = this.models.get(thread);
      if (prev !== undefined && modelKey(prev) !== modelKey(model)) {
        this.push(parent ? this.anchor(parent, m.createdAt) : undefined, { type: "model", key: `model:${m.id}`, from: prev, to: model, at: m.createdAt });
      }
      this.models.set(thread, model);
    }
    m.norm.items.forEach((item: Item | Placed, i) => this.foldItem(item as Placed, `${m.id}:${i}`, m.createdAt, model));
    if (m.norm.role === "agent" && m.norm.items.length > 0) {
      this.turnOpen = !m.norm.items.some((i) => i.kind === "ready");
    } else if (m.norm.role === "user") {
      this.turnOpen = true;
    }
  }

  private foldItem(item: Placed, key: string, at: number, model: string | undefined): void {
    const meta = item.agentMetadata;
    // happy-cli-go stamps agent task_* rows (and shell ones before 18a1464)
    // with their own tool id as the parent: that names the task, not a
    // thread. Taken as one, a backgrounded Bash whose call predates the
    // loaded history became a phantom "Sub-agent".
    const parentId = item.kind === "task" && item.parent === item.id ? undefined : item.parent;
    const parent = parentId ? this.anchor(parentId, at) : undefined;
    switch (item.kind) {
      case "text":
        // An agent's first user row is its prompt, already on the card.
        if (item.role === "user" && parent && this.isPrompt(parent, item.text)) return;
        this.push(
          parent,
          item.role === "user"
            ? { type: "user", key, text: item.text, ...(item.images ? { images: item.images } : {}), ...(item.imageFiles ? { imageFiles: item.imageFiles } : {}), at }
            : { type: "text", key, text: item.text, at, ...(model ? { model } : {}) },
        );
        break;
      case "thinking":
        this.push(parent, { type: "thinking", key, text: item.text, at });
        break;
      case "event":
        this.push(parent, { type: "event", key, text: item.text, at });
        break;
      case "sign-in":
        this.push(parent, { type: "sign-in", key, request: item.request, at });
        break;
      case "unknown":
        this.push(parent, { type: "unknown", key, label: item.type });
        break;
      case "ready":
        if (!item.parent) {
          for (const t of this.turnTools) {
            if (t.call.result) continue;
            t.ended = at;
            this.touch(t);
          }
          this.turnTools = [];
        }
        return;
      case "tool-call": {
        const own = AGENT_TOOLS.has(item.name);
        let t = this.tools.get(item.id);
        if (t) {
          const { call } = t;
          call.input = mergeToolInput(call.input, item.input);
          if (call.synthetic) {
            call.name = item.name;
            call.at = at;
            delete call.synthetic;
          } else if (!AGENT_TOOLS.has(call.name) && item.name !== "tool") {
            call.name = item.name;
          }
          this.touch(t);
        } else {
          t = this.addTool(parent, { type: "tool", key, id: item.id, name: item.name, input: item.input, children: NO_CHILDREN, at });
          this.tools.set(item.id, t);
          this.turnTools.push(t);
        }
        if (own) {
          const inputMeta = isObj(item.input) && isObj(item.input.agentMetadata) ? item.input.agentMetadata : undefined;
          const m = meta ?? inputMeta;
          if (m) t.call.agentMetadata = m;
          return;
        }
        break;
      }
      case "tool-result": {
        let t = this.tools.get(item.id);
        if (!t) {
          // The call may precede loaded history or arrive after its result.
          // Keep the output inspectable and let a later call fill in the row.
          t = this.addTool(parent, { type: "tool", key, id: item.id, name: "Tool result", input: undefined, children: NO_CHILDREN, at, synthetic: true });
          this.tools.set(item.id, t);
        }
        const { call } = t;
        // Child activity never settles the parent: results only attach by id.
        call.result = { output: item.output, isError: item.isError, status: item.status, at, ...(item.async ? { async: true as const } : {}) };
        this.open.delete(t);
        this.touch(t);
        if (item.async?.runId) call.runId = item.async.runId;
        if (item.async?.taskId) this.tasks.set(item.async.taskId, t);
        if (meta && AGENT_TOOLS.has(call.name)) {
          call.agentMetadata = meta;
          return;
        }
        break;
      }
      case "task": {
        // A running agent whose spawn row (and children) predate the loaded
        // history still surfaces through its progress ticks.
        const live = item.id && item.title && !TASK_TERMINAL.has(item.status) ? this.anchor(item.id, at) : undefined;
        const t = live || (item.id && this.tools.get(item.id)) || (item.taskId && this.tasks.get(item.taskId)) || undefined;
        if (!t) return;
        const { call } = t;
        if (item.runId) call.runId = item.runId;
        if (item.agents) this.workflowAgents(t, item.agents, at);
        // A late progress tick never reopens an agent that already ended.
        if (!(call.task && TASK_TERMINAL.has(call.task.status)))
          call.task = { status: item.status, summary: item.summary ?? call.task?.summary, title: call.task?.title ?? item.title, at };
        if (TASK_TERMINAL.has(call.task.status)) this.stopWorkflowAgents(t);
        this.touch(t);
        return;
      }
    }
    // A child row's metadata describes the thread it belongs to.
    if (meta && parent) {
      parent.call.agentMetadata = meta;
      this.touch(parent);
    }
  }

  /** Whether an agent's child user row is its prompt: it repeats the call's
   * prompt, or it opens an agent whose call carries none (then it is kept on
   * the anchor). */
  private isPrompt(a: ToolNode, text: string): boolean {
    const { call } = a;
    const p = isObj(call.input) && typeof call.input.prompt === "string" ? call.input.prompt.trim() : "";
    if (p) return text.includes(p);
    if (a.thread || call.prompt) return false;
    call.prompt = text;
    this.touch(a);
    return true;
  }

  /** A Claude Workflow's agents, as synthetic Agent children of its call: they
   * get cards, pages and a place in the running list like any sub-agent. Each
   * tick carries whole rows, so a row simply replaces its block's state. */
  private workflowAgents(w: ToolNode, agents: readonly WorkflowAgent[], at: number): void {
    for (const a of agents) {
      const id = `${w.call.id}#${a.index}`;
      let n = this.workflow.get(id);
      if (!n) {
        n = this.addTool(w, { type: "tool", key: `wf:${id}`, id, name: "Agent", input: a.input, children: NO_CHILDREN, at: a.startedAt ?? at, synthetic: true });
        this.workflow.set(id, n);
      }
      const { call } = n;
      if (call.task && TASK_TERMINAL.has(call.task.status)) continue;
      call.input = a.input;
      if (w.call.runId && a.agentId) call.transcript = { runId: w.call.runId, agentId: a.agentId };
      if (a.startedAt) call.at = a.startedAt;
      call.task = { status: a.status, summary: a.summary, activity: a.activity, at: TASK_TERMINAL.has(a.status) ? (a.endedAt ?? at) : at };
      this.touch(n);
    }
  }

  /** A Workflow that ended took any agent it never reported back down with it. */
  private stopWorkflowAgents(w: ToolNode): void {
    for (const n of w.thread?.entries ?? []) {
      if (!("call" in n) || !n.call.key.startsWith("wf:") || !n.call.task || TASK_TERMINAL.has(n.call.task.status)) continue;
      n.call.task = { ...n.call.task, status: "stopped" };
      this.touch(n);
    }
  }

  // ---- what lies over the rows ----

  private overlay(state: ChatState, agentState: AgentState, halted: boolean): void {
    if (halted !== this.halted) {
      this.halted = halted;
      for (const n of this.open) this.touch(n);
    }
    if (agentState !== this.agentState) {
      this.agentState = agentState;
      // Request ids are tool-call ids.
      const next = new Map<string, PermissionView>();
      for (const [id, r] of Object.entries(agentState.completedRequests ?? {})) next.set(id, { status: r.status, decision: r.decision, reason: r.reason });
      for (const id of Object.keys(agentState.requests ?? {})) next.set(id, { status: "pending" });
      for (const [id, p] of next) {
        const old = this.permissions.get(id);
        if (samePermission(old, p)) next.set(id, old!);
        else this.touch(this.tools.get(id));
      }
      for (const id of this.permissions.keys()) if (!next.has(id)) this.touch(this.tools.get(id));
      this.permissions = next;
      this.requests = Object.entries(agentState.requests ?? {}).map(([id, r]) => ({ type: "permission", key: `perm:${id}`, id, tool: r.tool, input: r.arguments }));
    }
    if (state.previews !== this.previews) {
      this.previews = state.previews;
      const touchAll = () => {
        for (const id of this.childPreviews.keys()) this.touch(this.tools.get(id));
      };
      touchAll();
      this.childPreviews = new Map();
      this.mainPreviews = [];
      for (const p of [...state.previews.values()].sort((a, b) => a.at - b.at)) {
        // A child preview whose anchor is unknown is never shown in the parent chat.
        if (!p.parent) this.mainPreviews.push(previewBlock(p));
        else this.childPreviews.set(p.parent, [...(this.childPreviews.get(p.parent) ?? []), previewBlock(p)]);
      }
      touchAll();
    }
    if (state.pending !== this.pending) {
      this.pending = state.pending;
      this.queued = state.pending.map((p) => ({
        user: { type: "user", key: `pending:${p.localId}`, text: p.text, ...(p.images ? { images: p.images } : {}), pending: p.failed ? "failed" : "sending", at: p.createdAt },
        thread: newThread(),
      }));
    }
    // A growing reply answers a sign-in like a landed one.
    if (this.signIns.length > 0) this.settleSignIns(this.mainPreviews.length > 0);
  }

  // ---- rendering ----

  private isStep(b: Block): b is StepBlock {
    return this.layout === "chat" && isStep(b);
  }

  private render(e: Entry, background: boolean): Block {
    if (!("call" in e)) return e;
    // A cached rendering is current: its thread starts over when `background` changes.
    if (e.out) return e.out;
    const { call } = e;
    const children = e.thread ? this.renderThread(e.thread, background || backgroundLive(call)) : NO_CHILDREN;
    const previews = this.childPreviews.get(call.id);
    const b: ToolBlock = { ...call, children: previews ? [...children, ...previews] : children };
    const permission = this.permissions.get(call.id);
    if (permission) b.permission = permission;
    // Close a call that will never get a result: its turn ended, or the
    // session is not working. Calls inside a live background agent, questions
    // and pending permissions still wait.
    if (!b.result && !background && (this.halted || e.ended !== undefined) && permission?.status !== "pending" && !ASKING_TOOLS.has(b.name)) {
      b.result = { output: undefined, isError: false, status: "interrupted", at: e.ended, interrupted: true };
    }
    return (e.out = this.flavor === "perplexity" && !permission ? perplexityStep(b) : b);
  }

  /** A thread's blocks, with runs of two or more steps (plain tool calls and
   * thinking) folded into one `steps` block. Text, questions, pending
   * permissions and sub-agents break a run. */
  private renderThread(t: Thread, background: boolean): Block[] {
    const { entries, starts } = t;
    if (background !== t.background) {
      t.background = background;
      t.done = starts.length = 0;
      t.out = [];
      for (const e of entries) if ("call" in e) e.out = undefined;
    }
    if (t.done === entries.length && t.changed.size === 0) return t.out;
    const out = t.out.slice();
    let from = t.done;
    for (const i of t.changed) {
      if (i >= t.done) continue;
      const g = groupAt(starts, i);
      const old = out[g]!;
      const b = this.render(entries[i]!, background);
      if (old.type === "steps" && this.isStep(b)) {
        const items = old.items.slice();
        items[i - starts[g]!] = b;
        out[g] = { ...old, items };
      } else if (old.type !== "steps" && this.isStep(old) === this.isStep(b)) out[g] = b;
      else from = Math.min(from, i); // it joins or leaves a run
    }
    t.changed.clear();
    if (from < entries.length) {
      let g = from < t.done ? groupAt(starts, from) : out.length;
      const before = out[g - 1];
      if (before && (before.type === "steps" || this.isStep(before))) g--; // the run may go on
      if (g < out.length) from = starts[g]!;
      out.length = starts.length = g;
      let run: StepBlock[] = [];
      const flush = () => {
        if (run.length > 0) out.push(run.length > 1 ? { type: "steps", key: `steps:${run[0]!.key}`, items: run } : run[0]!);
        run = [];
      };
      for (let i = from; i < entries.length; i++) {
        const b = this.render(entries[i]!, background);
        if (this.isStep(b)) {
          if (run.push(b) === 1) starts.push(i);
          continue;
        }
        flush();
        starts.push(i);
        out.push(b);
      }
      flush();
    }
    t.done = entries.length;
    return (t.out = out);
  }

  /** The transcript: turns in order, finished ones folded. The newest is in
   * progress while turnOpen; sends still queued after it do not finish it. */
  private assemble(): Block[] {
    const turns = [...this.turns, ...this.queued];
    const last = turns.length - 1;
    const live = !this.turnOpen ? -1 : this.mainPreviews.length > 0 ? last : this.turns.length - 1;
    const rows: Block[] = [];
    let day: Day | undefined;
    turns.forEach((t, i) => {
      let body = this.renderThread(t.thread, false);
      if (i === last && this.mainPreviews.length > 0) body = [...body, ...this.mainPreviews];
      if (!t.rows || t.body !== body || t.live !== (i === live) || t.dayBefore !== day?.key) {
        t.body = body;
        t.live = i === live;
        t.dayBefore = day?.key;
        if (this.layout === "agent") t.rows = t.user ? [t.user, ...body] : body;
        else {
          const shown = t.live ? body : foldTurn(body, t.user?.at);
          Object.assign(t, withDays(t.user ? [t.user, ...shown] : shown, day));
        }
      }
      day = t.day;
      for (const b of t.rows!) rows.push(b);
    });
    if (this.layout === "chat") {
      for (const b of this.requests) if (!this.tools.has(b.id)) rows.push(b);
    }
    return rows;
  }
}

/** The whole chat's view at once; an open chat keeps a ChatViewer instead. */
export function buildView(state: ChatState, agentState: AgentState, halted = false, layout: "chat" | "agent" = "chat"): ChatView {
  return new ChatViewer(layout).view(state, agentState, halted);
}

// ---- memo support ---------------------------------------------------------

function sameList(a: readonly Block[], b: readonly Block[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameBlock(a[i]!, b[i]!)) return false;
  return true;
}

function samePermission(a: PermissionView | undefined, b: PermissionView | undefined): boolean {
  if (a === b) return true;
  const [x, y] = [a, b] as ({ status: string; decision?: string; reason?: string } | undefined)[];
  return !!x && !!y && x.status === y.status && x.decision === y.decision && x.reason === y.reason;
}

function sameTool(a: ToolBlock, b: ToolBlock): boolean {
  const ar = a.result;
  const br = b.result;
  return (
    a.name === b.name &&
    a.input === b.input &&
    a.transcript?.runId === b.transcript?.runId &&
    a.transcript?.agentId === b.transcript?.agentId &&
    a.agentMetadata === b.agentMetadata &&
    a.at === b.at &&
    a.synthetic === b.synthetic &&
    a.prompt === b.prompt &&
    (a.task === b.task || (!!a.task && !!b.task && a.task.status === b.task.status && a.task.summary === b.task.summary && a.task.title === b.task.title && a.task.activity === b.task.activity && a.task.at === b.task.at)) &&
    (ar === br ||
      (!!ar && !!br && ar.output === br.output && ar.isError === br.isError && ar.status === br.status && ar.at === br.at && ar.async === br.async && ar.interrupted === br.interrupted)) &&
    samePermission(a.permission, b.permission) &&
    sameList(a.children, b.children)
  );
}

/** Structural equality of two views of the same block. Unchanged blocks keep
 * their identity, except after a full rebuild (older history paged in);
 * inputs/outputs keep theirs always, so this is cheap either way. */
export function sameBlock(a: Block, b: Block): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.key !== b.key) return false;
  if (a.type === "tool") return sameTool(a, b as ToolBlock);
  if (a.type === "steps") return sameList(a.items, (b as typeof a).items);
  if (a.type === "work") {
    const w = b as typeof a;
    return a.from === w.from && a.to === w.to && sameList(a.items, w.items);
  }
  const ao = a as unknown as Record<string, unknown>;
  const bo = b as unknown as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  return ak.every((k) => ao[k] === bo[k]);
}

/** Remembers a fact about each block. Rendered blocks never change, so the
 * block itself is the key and nothing needs invalidating. */
export function perBlock<B extends Block, T>(fact: (b: B) => T): (b: B) => T {
  const cache = new WeakMap<B, { v: T }>();
  return (b) => {
    let hit = cache.get(b);
    if (!hit) cache.set(b, (hit = { v: fact(b) }));
    return hit.v;
  };
}

/** Claude reports `[1m]`-style context markers on some ids but not others. */
const modelKey = (m: string) => m.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Computer sends a title first, then sometimes a command under the same id.
// Decide after merging so a late command, output or failure stays inspectable.
function perplexityStep(b: ToolBlock): StepBlock {
  const input = b.input;
  if (!isObj(input) || typeof input.description !== "string" || !input.description.trim()) return b;
  const title = input.description;
  if (b.name === "tool" && Object.keys(input).length === 1 && !b.result?.isError && !b.result?.output) {
    return { type: "thinking", key: b.key, text: title, at: b.at };
  }
  return { ...b, computerTitle: title };
}

function mergeToolInput(prev: unknown, next: unknown): unknown {
  if (next === undefined) return prev;
  if (isObj(prev) && isObj(next)) {
    if (Object.keys(next).length === 0) return prev;
    return { ...prev, ...next };
  }
  return next;
}
