import { describe, expect, it } from "vitest";
import { viewFor, viewForCall } from "./registry";
import type { Block, ToolBlock } from "@/lib/sync/chat";
import { backgroundJobs, liveActivity, runningAgents, stepLabel, stepsSummary } from "./steps";

const tool = (id: string, name: string, input: unknown, at: number, done?: number, extra: Partial<ToolBlock> = {}): ToolBlock => ({
  type: "tool",
  key: id,
  id,
  name,
  input,
  children: [],
  at,
  ...(done !== undefined ? { result: { output: "", isError: false, at: done } } : {}),
  ...extra,
});
const user: Block = { type: "user", key: "u", text: "go", at: 1 };

describe("liveActivity", () => {
  it("names the running call and when it started, counting the turn only", () => {
    const old = tool("o", "Bash", { command: "ls" }, 0, 0);
    const a = liveActivity([old, user, { type: "steps", key: "s", items: [tool("r", "Read", { file_path: "/a" }, 2, 3), tool("b", "Bash", { command: "npm test", description: "Run tests" }, 4)] }]);
    expect(a).toMatchObject({ kind: "tool", since: 4, lastAt: 4, steps: 2, agents: 0 });
    expect(a.label).toContain("Run tests");
  });

  it("follows a running sub-agent down to its own call", () => {
    const agent = tool("ag", "Agent", { description: "Explore" }, 2, undefined, { children: [tool("g", "Grep", { pattern: "x" }, 5)] });
    const a = liveActivity([user, agent]);
    expect(a).toMatchObject({ kind: "tool", since: 5, steps: 1, agents: 1 });
  });

  it("waits on the user before anything else", () => {
    const ask = tool("q", "AskUserQuestion", { questions: [] }, 2);
    expect(liveActivity([user, ask, tool("b", "Bash", {}, 3)]).kind).toBe("waiting");
  });

  it("writes while a reply streams, else thinks", () => {
    expect(liveActivity([user, { type: "text", key: "t", text: "Hi", streaming: true }]).kind).toBe("writing");
    expect(liveActivity([user, tool("b", "Bash", {}, 2, 9)])).toMatchObject({ kind: "thinking", lastAt: 9 });
  });
});

describe("backgroundJobs", () => {
  it("finds live background shell jobs in folded turns, not ended ones or agents", () => {
    const job = (id: string, extra: Partial<ToolBlock> = {}) => tool(id, "Bash", {}, 2, undefined, { result: { output: "", isError: false, async: true }, ...extra });
    const blocks: Block[] = [
      user,
      { type: "work", key: "w", items: [{ type: "steps", key: "s", items: [job("live"), job("done", { task: { status: "completed", at: 3 } })] }] },
      job("agent", { name: "Agent" }),
    ];
    expect(backgroundJobs(blocks).map((b) => b.id)).toEqual(["live"]);
  });
});

describe("runningAgents", () => {
  it("lists running agents in order, nested ones deeper, through folds", () => {
    const inner = tool("in", "Agent", { description: "Inner" }, 3);
    const outer = tool("out", "Agent", { description: "Outer" }, 2, undefined, { children: [inner] });
    const done = tool("done", "Agent", { description: "Done" }, 1, 5, { children: [tool("x", "Agent", { description: "Under done" }, 2)] });
    const list = runningAgents([{ type: "work", key: "w", items: [done] }, user, outer]);
    expect(list.map((a) => [a.b.id, a.depth])).toEqual([
      ["x", 0],
      ["out", 0],
      ["in", 1],
    ]);
  });
});

describe("File reads", () => {
  it("shows Codex image views as file reads with the existing preview", () => {
    const b = tool("i", "view_image", { path: "/tmp/lampclose.jpg" }, 1, 2);
    expect(stepLabel(b)).toEqual({ title: "Read", summary: "/tmp/lampclose.jpg" });
    expect(viewForCall(b).Body).toBe(viewFor("Read").Body);
    expect(stepsSummary([b])).toBe("Read 1 file");
  });

  it("shows simple Claude Bash reads while keeping mixed commands inspectable", () => {
    const b = tool("r", "Bash", { command: "tail -c 380 /tmp/turnlog" }, 1);
    expect(stepLabel(b)).toEqual({ title: "Read", summary: "/tmp/turnlog" });
    expect(viewForCall(b).Body).toBe(viewFor("Bash").Body);
    expect(stepLabel(tool("m", "Bash", { command: "tail -c 380 /tmp/turnlog; date -u" }, 1)).title).toBe("Bash");
  });

  it("summarizes a batch of reads from the CLI's untyped parsed_cmd", () => {
    const cmd = "head -28 cmd/server.go; head -72 internal/app.go";
    const b = tool("r", "CodexBash", { command: [cmd], parsed_cmd: [{ cmd }] }, 1);
    expect(stepLabel(b)).toEqual({ title: "Read", summary: "cmd/server.go, internal/app.go" });
    expect(stepsSummary([b])).toBe("Read 2 files");
  });

  it("recognizes wrapped commands with a working directory and quoted paths", () => {
    const b = tool("r", "exec_command", { command: ["bash", "-lc", "cd src && sed -n '1,20p' 'my file.ts'"] }, 1);
    expect(stepLabel(b)).toEqual({ title: "Read", summary: "src/my file.ts" });
  });

  it("preserves shell details, failure badges and approval prompts", () => {
    const b = tool("r", "exec_command", { cmd: "cat missing.txt" }, 1);
    expect(stepLabel({ ...b, permission: { status: "pending" } })).toEqual({ title: "Shell", summary: "cat missing.txt" });
    b.result = { output: { exitCode: 1, stderr: "missing" }, isError: true, at: 2 };
    const view = viewForCall(b);
    expect(view.kind).toBe("read");
    expect(view.Body).toBe(viewFor("exec_command").Body);
    expect(view.badge?.(b)).toBe("exit 1");
  });

  it("uses explicit read actions and keeps mixed actions as shell calls", () => {
    const read = { type: "read", path: "src/index.ts" };
    expect(stepLabel(tool("r", "shell", { parsed_cmd: [read] }, 1)).summary).toBe("src/index.ts");
    expect(stepLabel(tool("m", "shell", { command: "cat a", commandActions: [read, { type: "unknown" }] }, 1)).title).toBe("Shell");
  });

  // Recorded from codex 0.180 through the daemon's `codexCommandToolPayload`.
  it("takes Codex's word for what a command reads", () => {
    const cmd = "nl -ba app.ts | sed -n '1,20p'";
    const read = (path: string) => ({ type: "read", cmd, name: "app.ts", path });
    const input = (...parsed_cmd: object[]) => ({ command: [`/bin/bash -lc "${cmd}"`], parsed_cmd });
    expect(stepLabel(tool("r", "CodexBash", input(read("/w/src/app.ts")), 1))).toEqual({ title: "Read", summary: "/w/src/app.ts" });
    // Two parts of one file are one file.
    expect(stepsSummary([tool("t", "CodexBash", input(read("/w/a"), read("/w/a"), read("/w/b")), 1)])).toBe("Read 2 files");
    const search = { type: "search", cmd: "rg v1", query: "v1" };
    expect(stepLabel(tool("s", "CodexBash", input(read("/w/a"), search), 1)).title).toBe("Shell");
  });

  it("reads the script itself where Codex's parser gave up", () => {
    const cmd = "cat README.md src/app.ts";
    const b = tool("u", "CodexBash", { command: [`/bin/bash -lc '${cmd}'`], parsed_cmd: [{ type: "unknown", cmd }] }, 1);
    expect(stepLabel(b)).toEqual({ title: "Read", summary: "README.md, src/app.ts" });
  });

  it.each([
    ["nl -ba src/app.ts | sed -n '1,20p'", "src/app.ts"],
    ["cat a.log | tail -n +5 | head -20", "a.log"],
    ["sed -n '10,$p' a; sed -n '1,5p' a", "a"],
    ["printf '\\n--- a; b | c ---\\n'; cat a.md; echo \"== b ==\"\ncat -n b.md\n", "a.md, b.md"],
    ["cat 'src/routes/s.$id.tsx' ~/notes.md", "src/routes/s.$id.tsx, ~/notes.md"],
  ])("recognizes %s", (command, summary) => {
    expect(stepLabel(tool("r", "CodexBash", { command }, 1))).toEqual({ title: "Read", summary });
  });

  it.each([
    "sed -i 's/a/b/' a",
    "cat a > b",
    "tail -6 file; rg pattern",
    "cat a | sort",
    "cat $(echo a)",
    "cd src",
    "cat a | sh",
    "cat a | tee b",
    "cat a || rm a",
    "cat a & rm a",
    "cat a | cat b",
    "cat a |",
    "echo hi",
    "echo hi > a; cat a",
    "echo \"$(rm b)\"; cat a",
    "echo hi | tee b; cat a",
    "cat \"$FILE\"",
    "cat 'a",
    "nl -ba | sed -n '1,20p'",
    "cat <<'EOF'\nhi\nEOF",
    "",
  ])("keeps %s as Shell", (command) => {
    expect(stepLabel(tool("s", "CodexBash", { command }, 1)).title).toBe("Shell");
  });
});
