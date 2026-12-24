// An account whose sessions spawned others (see src/lib/sync/fleet.ts).
import type { FolderDoc } from "../src/lib/sync/folders";
import { createMock, MOCK_SERVER } from "./mock";

const min = 60_000;
type Extra = { ago?: number; archived?: boolean; active?: boolean; agentState?: unknown; lastSeq?: number };

/** Three fleets (mid-run, nearly finished, finished), an only child and plain neighbours. */
export function createFleetMock() {
  const mock = createMock();
  const now = Date.now();
  const mk = (id: string, title: string, project: string, meta: object, e: Extra = {}) => ({
    ...mock.sessions[0]!, id, seq: 1, metadataVersion: 1, dataEncryptionKey: null,
    metadata: mock.enc({ path: `/workspace/${project}`, host: "happy-daemon", machineId: "m-k8s", runtimeType: "kubernetes", podPhase: "Running", flavor: "claude", repoUrl: `https://github.com/acme/${project}`, summary: { text: title }, ...meta }),
    agentState: e.agentState ? mock.enc(e.agentState) : null, agentStateVersion: e.agentState ? 1 : 0,
    active: e.active ?? !e.archived, archived: e.archived ?? false, lifecycleStateCleartext: e.archived ? "archived" : "running",
    activeAt: now - (e.archived ? (e.ago ?? 0) : 0), createdAt: now - 3 * 24 * 60 * min, updatedAt: now - (e.ago ?? 0), lastSeq: e.lastSeq ?? 0,
  }) as (typeof mock.sessions)[number];
  const said = (text: string, ago: number, turn: object = {}) => ({ lastTurn: { text, updatedAt: now - ago, ...turn } });
  const kid = (parentSessionId: string, text: string, ago: number) => ({ parentSessionId, ...said(text, ago) });
  const ok = { requests: { p1: { tool: "Bash", arguments: { command: "npm publish --access public" }, createdAt: now - 4 * min } } };
  const sessions = [
    // Mid-run: everything at once, inside no folder.
    mk("p1", "Release 2.4: split the work and ship it", "some-project", said("Six of nine are back. Waiting for the publish step and the two migrations.", 3 * min), { ago: 3 * min }),
    mk("k1", "some-project", "some-project", kid("p1", "Ready to publish", 4 * min), { ago: 4 * min, agentState: ok }),
    mk("k2", "some-project", "some-project", kid("p1", "Porting the billing migration to the new schema", 2 * min), { ago: 2 * min }),
    mk("k3", "Run the e2e suite against staging", "some-project", kid("p1", "Shard 3 of 4 is green, last one running", 1 * min), { ago: 1 * min }),
    mk("k4", "some-project", "some-project", { ...kid("p1", "Reading the lockfile", 12 * min), podPhase: "Failed", lifecycleState: "errored", lifecycleStateError: "Pod evicted, the node ran out of memory" }, { ago: 12 * min }),
    mk("k5", "some-project", "some-project", kid("p1", "Changelog drafted from 48 merged pull requests", 9 * min), { ago: 9 * min, lastSeq: 2 }),
    mk("k6", "Bump the SDK and regenerate the clients for every supported language", "some-project", kid("p1", "Done, 14 files changed", 15 * min), { ago: 15 * min, lastSeq: 1 }),
    mk("k7", "some-project", "some-project", kid("p1", "Docs screenshots refreshed in light and dark", 22 * min), { ago: 22 * min, archived: true }),
    mk("k8", "Audit licences", "some-project", kid("p1", "No copyleft dependency found", 31 * min), { ago: 31 * min, archived: true }),
    mk("k9", "some-project", "some-project", kid("p1", "Removed 1,200 lines of dead feature flags", 40 * min), { ago: 40 * min, archived: true }),
    mk("o1", "Why does the nightly job run twice?", "some-project", said("The cron entry exists in both the chart and the cluster.", 55 * min), { ago: 55 * min }),
    // Eight archived, one running, filed in a folder.
    mk("p2", "child session fleet", "happy-web", said("Eight reports are in, one still running.", 6 * min), { ago: 6 * min }),
    ...Array.from({ length: 9 }, (_, i) => mk(`f${i}`, "happy-web", "happy-web", kid("p2", ["Measuring first paint on a throttled phone", "Folder drag works with keyboard", "Unread sync verified across two browsers", "Swipe thresholds feel right at 88 px", "CSP holds on every route", "Palette ranks recents first", "Rail icons align at 56 px", "Usage popup fits 320 px", "Inbox replies keep drafts"][i]!, (6 + i * 7) * min), { ago: (6 + i * 7) * min, archived: i > 0 })),
    // All finished.
    mk("p3", "Compare five queue libraries", "infra", said("Recommendation: keep what we have; details in the doc.", 3 * 60 * min), { ago: 3 * 60 * min }),
    ...Array.from({ length: 5 }, (_, i) => mk(`q${i}`, `Evaluate option ${i + 1}`, "infra", kid("p3", "Report written", 4 * 60 * min), { ago: 4 * 60 * min })),
    // A pair and an only child, plus plain neighbours.
    mk("p4", "Terraform drift report", "infra", said("Three resources changed outside Terraform.", 70 * min), { ago: 70 * min }),
    mk("g1", "Collect state from every region", "infra", kid("p4", "eu-west is left", 20 * min), { ago: 20 * min }),
    mk("n1", "Make the session list virtualizer keep group headers sticky while scrolling on Android Chrome", "happy-web", said("Sticky headers work; checking the momentum scroll next.", 14 * min), { ago: 14 * min }),
    mk("n2", "Port nvim config to lazy.nvim", "dotfiles", said("Plugins load lazily, startup is 38 ms.", 26 * 60 * min), { ago: 26 * 60 * min, active: false }),
    mk("n3", "Investigate why the daemon drops the websocket after laptop sleep and reconnects twice", "happy-cli-go", said("Both handlers fire. Which one should win?", 2 * 60 * min, { endedWithQuestion: true }), { ago: 2 * 60 * min }),
  ];
  mock.sessions.splice(0, mock.sessions.length, ...sessions);
  for (const [id, n] of [["k5", 2], ["k6", 1]] as const)
    mock.messages[id] = Array.from({ length: n }, (_, i) => ({ id: `${id}-${i}`, seq: i + 1, localId: null, createdAt: now - 9 * min, content: JSON.stringify({ t: "encrypted", c: mock.enc({ role: "agent", content: { type: "codex", data: { type: "message", message: `Result ${i}` } } }) }) }));
  return mock;
}

export const FLEET_FOLDERS: FolderDoc = { folders: { w: { name: "Web client", parent: null, anchor: null }, i: { name: "Infra", parent: null, anchor: null } }, sessions: { p2: "w", n1: "w", p3: "i", p4: "i" } };
export const FLEET_THINKING = ["p1", "k2", "f0"];
/** Between turns, waiting for tasks they started. */
export const FLEET_BACKGROUND = ["k3", "g1"];

/** What the browser has seen: two finished children are unread. */
export const FLEET_SEEN = [`happy.seen:${MOCK_SERVER}`, JSON.stringify({ k5: 0, k6: 0 })] as const;
