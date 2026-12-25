import { describe, expect, it } from "vitest";
import type { SessionItem } from "./account";
import { checkWorkspaceDeleted, cleanupText, parseWorkspaces, unsavedText, workspacesByNode, type Workspace } from "./workspaces";

const ws = (sessionId: string, over: Partial<Workspace> = {}): Workspace => ({ sessionId, claim: `${sessionId}-workspace`, node: "n1", createdAt: 1, gone: false, ...over });
const session = (id: string, lastTurn?: object) => ({ id, meta: { summary: { text: `Title ${id}` }, lastTurn } }) as unknown as SessionItem;

describe("workspacesByNode", () => {
  it("puts the fullest node first and what is deleted next on top", () => {
    const groups = workspacesByNode(
      [ws("kept-new", { createdAt: 9 }), ws("kept-old", { createdAt: 2 }), ws("late", { deleteAt: 20 }), ws("soon", { deleteAt: 10 }), ws("big", { node: "n2", sizeBytes: 5 })],
      [],
    );
    expect(groups.map((g) => [g.node, g.bytes, g.rows.map((r) => r.sessionId)])).toEqual([
      ["n2", 5, ["big"]],
      ["n1", 0, ["soon", "late", "kept-old", "kept-new"]],
    ]);
  });

  it("only calls a workspace clean when the session said so", () => {
    const rows = workspacesByNode([ws("clean"), ws("dirty"), ws("silent"), ws("gone", { gone: true }), ws("unlisted")], [
      session("clean", { text: "done" }),
      session("dirty", { text: "done", gitDirty: 1, gitAhead: 2 }),
      session("silent"),
    ])[0]!.rows;
    expect(rows.map((r) => [r.title, unsavedText(r.unsaved)])).toEqual([
      ["Title clean", ""],
      ["Title dirty", "1 uncommitted file, 2 unpushed commits"],
      ["Title silent", "Unpushed work unknown"],
      ["Deleted session", "Unpushed work unknown"],
      ["Session unlisted", "Unpushed work unknown"],
    ]);
  });
});

it("cleanupText", () => {
  const h = 3_600_000;
  expect([undefined, -h, 60_000, 6 * h, 71 * h].map((d) => cleanupText(d === undefined ? d : 100 * h + d, 100 * h))).toEqual([
    "Kept until you delete it",
    "Deleted soon",
    "Deleted in 1m",
    "Deleted in 6h",
    "Deleted in 3d",
  ]);
});

it("reports the daemon's refusals", () => {
  expect(() => checkWorkspaceDeleted({ success: false, error: "the session is running again; stop it first" })).toThrow("running again");
  expect(() => checkWorkspaceDeleted(null)).toThrow();
  expect(() => parseWorkspaces({ success: false, error: "boom" })).toThrow("boom");
  expect(parseWorkspaces({ success: true, supported: true, workspaces: [ws("a")], unidentified: 2 })).toMatchObject({ workspaces: [{ sessionId: "a" }], unidentified: 2 });
});
