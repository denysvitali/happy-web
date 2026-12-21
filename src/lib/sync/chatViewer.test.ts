// An open chat folds new rows into the view it has; whatever arrives, in
// whatever order, it must show what a rebuild from scratch would.
import { describe, expect, it } from "vitest";
import { messageCount } from "@/components/chat/scroll";
import { backgroundJobs, latestPlan, liveActivity, runningAgents } from "@/components/chat/tools/steps";
import { addMessages, addPending, addPreview, buildView, ChatViewer, clearPreviews, emptyChat, failPending, type Block, type ChatMessage, type ChatState } from "./chat";
import type { AgentState } from "./decode";
import type { Placed } from "./normalize";
import { SECRET_RESPOND_METHOD, SECRET_TOOL } from "./secretInput";

/** Small seeded generator (mulberry32), so a failure names its seed. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return { chance: (p: number) => next() < p, upTo, pick: <T>(a: readonly T[]): T => a[upTo(a.length)]! };
}
type Random = ReturnType<typeof random>;

const IDS = Array.from({ length: 12 }, (_, i) => `t${i}`);
const TASKS = ["k1", "k2", "k3"];

function randomItem({ chance, upTo, pick }: Random): Placed {
  const parent = chance(0.35) ? { parent: pick(IDS) } : {};
  const meta = chance(0.1) ? { agentMetadata: { model: pick(["a", "b"]) } } : {};
  const kind = upTo(20);
  if (kind < 4) return { kind: "text", role: chance(0.35) ? "user" : "agent", text: pick(["hi", "do it", "do it now"]), ...parent, ...meta };
  if (kind < 6) return { kind: "thinking", text: "hm", ...parent, ...meta };
  if (kind < 11) {
    const name = pick(["Bash", "Bash", "Edit", "mcp__loki__query", "TodoWrite", "Agent", "Workflow", "AskUserQuestion", "tool"]);
    return { kind: "tool-call", id: pick(IDS), name, input: pick([undefined, {}, { file_path: "/a" }, { prompt: "do it" }]), ...parent, ...meta };
  }
  if (kind < 15) {
    const receipt = chance(0.25) ? { async: pick([{}, { taskId: pick(TASKS) }, { taskId: "k3", runId: "run" }]) } : {};
    return { kind: "tool-result", id: pick(IDS), output: "o", isError: chance(0.2), ...receipt, ...parent, ...meta };
  }
  if (kind < 18) {
    const id = pick(IDS);
    const agents = Array.from({ length: upTo(3) }, () => ({ index: upTo(3), agentId: "g", input: { description: "d" }, status: pick(["queued", "running", "completed"]) }));
    return {
      kind: "task",
      status: pick(["running", "running", "completed", "failed"]),
      ...(chance(0.7) ? { id, ...(chance(0.3) ? { parent: id } : {}) } : {}),
      ...(chance(0.5) ? { taskId: pick(TASKS) } : {}),
      ...(chance(0.4) ? { title: "T" } : {}),
      ...(agents.length ? { agents } : {}),
    };
  }
  if (kind < 19) return pick<Placed>([{ kind: "event", text: "e" }, { kind: "sign-in", request: { url: "u" } as never }, { kind: "unknown", type: "z" }]);
  return { kind: "ready" };
}

/** Requests waiting for the user: calls in the chat, one it never shows, and
 * the private-input card. */
const REQUESTS: AgentState["requests"] = {
  ...Object.fromEntries([...IDS, "elsewhere"].map((id) => [id, { tool: "Bash", arguments: { command: "ls" }, createdAt: 0 }])),
  secret: { tool: SECRET_TOOL, arguments: { command: "login --stdin", method: SECRET_RESPOND_METHOD, fields: [{ name: "password" }] }, createdAt: 0 },
};

function randomAgentState({ upTo, pick }: Random): AgentState {
  const some = (n: number, ids: readonly string[]) => Array.from({ length: upTo(n) }, () => pick(ids));
  return {
    requests: Object.fromEntries(some(3, [...Object.keys(REQUESTS!), "secret", "secret"]).map((id) => [id, REQUESTS![id]!])),
    completedRequests: Object.fromEntries(
      some(3, IDS).map((id) => [id, { tool: "Bash", arguments: {}, createdAt: 0, completedAt: 0, status: pick(["approved", "denied"]), reason: undefined, mode: undefined, decision: "d" }]),
    ),
  };
}

function freeze(v: unknown): void {
  if (typeof v !== "object" || v === null || Object.isFrozen(v)) return;
  Object.freeze(v);
  Object.values(v).forEach(freeze);
}

const facts = (blocks: readonly Block[]) => [liveActivity(blocks), runningAgents(blocks), backgroundJobs(blocks), latestPlan(blocks), messageCount(blocks)];

/** Plays a random chat, handing every state to `check`. */
function play(seed: number, check: (s: ChatState, agentState: AgentState, halted: boolean) => void) {
  const r = random(seed);
  const { chance, upTo, pick } = r;
  let seq = 0;
  let at = 1_760_000_000_000;
  const message = (): ChatMessage => {
    seq++;
    at += pick([10, 60_000, 7 * 3_600_000]);
    const model = chance(0.3) ? { model: pick(["m1", "m1[1m]", "m2"]) } : {};
    const items = Array.from({ length: chance(0.7) ? 1 : upTo(4) }, () => randomItem(r));
    return { id: `m${seq}`, seq, createdAt: at, ...(chance(0.1) ? { localId: "l1" } : {}), norm: { role: chance(0.2) ? "user" : "agent", items, ...model } };
  };
  let s = emptyChat;
  let agentState: AgentState = {};
  let halted = false;
  let late: ChatMessage[] = [];
  for (let step = 0; step < 40; step++) {
    const what = upTo(12);
    if (what < 7) {
      const rows = Array.from({ length: 1 + upTo(3) }, message);
      if (chance(0.1)) late.push(rows.shift()!); // a gap, or older history
      s = addMessages(s, rows);
    } else if (what < 8) {
      s = addMessages(s, late);
      late = [];
    } else if (what < 9) {
      s = addPreview(s, { streamId: pick(["s1", "s2"]), text: "x".repeat(1 + upTo(40)), at: at + upTo(50), ...(chance(0.4) ? { parent: pick(IDS) } : {}) });
    } else if (what < 10) {
      if (chance(0.5)) s = clearPreviews(s);
      else s = addPending(s, { localId: "l1", text: "q", createdAt: at });
      if (chance(0.3)) s = failPending(s, "l1");
    } else if (what < 11) agentState = randomAgentState(r);
    else halted = !halted;
    // Several changes may land between two renders.
    if (chance(0.7)) check(s, agentState, halted);
  }
}

describe("ChatViewer", () => {
  it.each(["chat", "agent"] as const)("shows what a full rebuild would (%s layout)", (layout) => {
    for (let seed = 1; seed <= 40; seed++) {
      const viewer = new ChatViewer(layout);
      play(seed, (s, agentState, halted) => {
        const view = viewer.view(s, agentState, halted);
        freeze(view.blocks); // changing a block it has shown throws from here on
        const rebuilt = buildView(s, agentState, halted, layout);
        expect(view, `seed ${seed}`).toEqual(rebuilt);
        if (layout === "chat") expect(facts(view.blocks), `seed ${seed}`).toEqual(facts(rebuilt.blocks));
        expect(viewer.view(s, agentState, halted)).toBe(view);
      });
    }
  }, 30_000);

  it("keeps the private input card last, unfolded and waiting until it is answered", () => {
    const row = (seq: number, item: Placed): ChatMessage => ({ id: `m${seq}`, seq, createdAt: seq, norm: { role: "agent", items: [item] } });
    const waiting: AgentState = { requests: { secret: REQUESTS!.secret! } };
    const viewer = new ChatViewer();
    let s = addMessages(emptyChat, [row(1, { kind: "tool-call", id: "a", name: "Bash", input: {} }), row(2, { kind: "tool-result", id: "a", output: "", isError: false })]);
    const card = viewer.view(s, waiting).blocks.at(-1)!;
    expect(card).toMatchObject({ type: "permission", key: "perm:secret", tool: SECRET_TOOL });
    s = addMessages(s, [row(3, { kind: "text", role: "agent", text: "Waiting" }), row(4, { kind: "ready" })]);
    s = addPreview(s, { streamId: "s", text: "more", at: 5 });
    const { blocks } = viewer.view(s, waiting);
    // The very same block: what the user has typed so far lives in its card.
    expect(blocks.at(-1)).toBe(card);
    expect(liveActivity(blocks).kind).toBe("waiting");
    expect(viewer.view(s, {}).blocks.map((b) => b.type)).not.toContain("permission");
  });

  it("reads only new rows, and leaves every block they do not touch as it was", () => {
    let reads = 0;
    const row = (seq: number, role: "user" | "agent", ...items: Placed[]): ChatMessage => ({
      id: `m${seq}`,
      seq,
      createdAt: seq,
      get norm() {
        reads++;
        return { role, items };
      },
    });
    const rows: ChatMessage[] = [];
    let seq = 0;
    for (let turn = 0; turn < 50; turn++) {
      rows.push(row(++seq, "user", { kind: "text", role: "user", text: "go" }));
      for (let i = 0; i < 10; i++) {
        rows.push(row(++seq, "agent", { kind: "tool-call", id: `c${seq}`, name: "Bash", input: {} }, { kind: "tool-result", id: `c${seq}`, output: "", isError: false }));
      }
      rows.push(row(++seq, "agent", { kind: "text", role: "agent", text: "done" }), row(++seq, "agent", { kind: "ready" }));
    }
    const viewer = new ChatViewer();
    let s = addMessages(emptyChat, rows);
    const before = viewer.view(s, {}).blocks;

    const added = row(++seq, "user", { kind: "text", role: "user", text: "again" });
    s = addMessages(s, [added]);
    reads = 0;
    const after = viewer.view(s, {}).blocks;
    expect(reads).toBeLessThan(10);
    expect(after).toHaveLength(before.length + 1);
    expect(before.every((b, i) => after[i] === b)).toBe(true);

    s = addPreview(s, { streamId: "s", text: "Hel", at: seq });
    const streaming = viewer.view(s, {}).blocks;
    expect(after.every((b, i) => streaming[i] === b)).toBe(true);
  });
});

describe("addMessages", () => {
  it("still knows every id of a state that was already appended to", () => {
    const row = (id: string, seq: number): ChatMessage => ({ id, seq, createdAt: seq, norm: { role: "agent", items: [] } });
    const one = addMessages(emptyChat, [row("a", 1)]);
    const two = addMessages(one, [row("b", 2)]);
    // Branching off `one` again: "b" is new to it, "a" is not.
    expect(addMessages(one, [row("a", 5), row("b", 6)]).messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(addMessages(two, [row("b", 7)])).toBe(two);
    expect(addMessages(emptyChat, [row("a", 1)]).messages).toHaveLength(1);
  });
});
