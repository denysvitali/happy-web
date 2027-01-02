// Mocked Happy server for Playwright: HTTP via page.route, socket.io via
// page.routeWebSocket (engine.io v4 framing). Everything is encrypted with
// a per-test account secret (legacy secretbox) like a real server would hold.
import { expect, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import nacl from "tweetnacl";
import { DEMO_IMAGE, demoAgentState, demoRecords, opsAgentState, opsRecords, opsTodos } from "../src/components/chat/fixtures";
import { decodeBase64, encodeBase64 } from "../src/lib/crypto/base64";
import { decryptLegacyBytes, decryptLegacyJson, encryptDataKeyJson, encryptForPublicKey, encryptLegacyJson, importAesKey, parsePlain } from "../src/lib/crypto/primitives";
import type { FolderDoc } from "../src/lib/sync/folders";

export const MOCK_SERVER = "https://mock.happy.test";
/** Account u1's token; only its claims are ever read. */
export const MOCK_TOKEN = `h.${btoa(JSON.stringify({ user: "u1" })).replace(/=+$/, "")}.s`;

/** Mirrors CHUNK_BYTES in src/lib/sync/files.ts (dd bs). */
const MOCK_CHUNK = 768 * 1024;
/** Big enough to take the streamed-download path (files.ts SPOOL_FROM). */
export const BIG_FILE_SIZE = 128 * 1024 * 1024 + 123;
const png = Buffer.from(DEMO_IMAGE, "base64");
const mockPng = { size: png.length, read: (start: number, len: number) => png.subarray(start, start + len) };
/** Files the mocked `bash` serves; firmware.bin is all zeros, made on demand. */
const MOCK_FILES: Record<string, { size: number; read(start: number, len: number): Buffer }> = {
  "/home/denys/src/app/dist/screenshot.png": mockPng,
  "/tmp/charging.png": mockPng,
  "/tmp/view360.png": mockPng,
  "/tmp/my notes.txt": { size: 11, read: () => Buffer.from("Hello world") },
  "/home/denys/src/app/dist/firmware.bin": { size: BIG_FILE_SIZE, read: (_, len) => Buffer.alloc(len) },
};

export type RpcHandler = (params: unknown) => unknown;

export interface MockOptions {
  /** Extra RPC handlers keyed by full method (`<id>:<name>`) or bare name. */
  rpc?: Record<string, RpcHandler>;
  /** Session folders to start with (default: a small realistic tree; null: none). */
  folders?: FolderDoc | null;
  /** Extra sessions reported mid-turn. */
  thinking?: string[];
  /** Sessions between turns whose background tasks still run. */
  background?: string[];
  /** Bare RPC names no daemon registered: answered like the server does, with `handler_offline`. */
  unregistered?: string[];
}

/** The folder tree the mocked account starts with. */
export const MOCK_FOLDERS: FolderDoc = {
  folders: {
    fweb: { name: "Web client", parent: null, anchor: null },
    finfra: { name: "Infra", parent: null, anchor: null },
    fcloud: { name: "Cloud", parent: "finfra", anchor: null },
    fhelp: { name: "Reviews", parent: null, anchor: "r1" },
  },
  sessions: { s2: "fweb", r1: "fweb", r3: "fweb", r5: "fweb", s3: "fcloud", r2: "fhelp" },
};

export function createMock() {
  const secret = nacl.randomBytes(32);
  const enc = (v: unknown) => encodeBase64(encryptLegacyJson(v, secret));
  const dec = (b64: string) => decryptLegacyJson(decodeBase64(b64), secret);
  const now = Date.now();
  const min = 60_000;

  const machines = [
    { id: "m-laptop", meta: { host: "laptop", displayName: "denys@laptop", homeDir: "/home/denys", platform: "darwin", happyCliVersion: "0.42.0", spawnBackends: ["local"] } },
    { id: "m-k8s", meta: { host: "happy-daemon", displayName: "happy-daemon (k8s)", homeDir: "/root", spawnBackends: ["local", "kubernetes"], defaultSpawnBackend: "kubernetes", kubernetesCheckoutBaseDir: "/workspace", introspection: true } },
  ].map((m) => ({
    id: m.id,
    seq: 1,
    metadata: enc(m.meta),
    metadataVersion: 1,
    daemonState: null,
    daemonStateVersion: 0,
    dataEncryptionKey: null,
    active: true,
    activeAt: now,
    createdAt: now - 30 * 24 * 60 * min,
    updatedAt: now,
  }));

  const mkSession = (id: string, meta: object, extra: Partial<{ active: boolean; archived: boolean; ago: number; lastSeq: number; agentState: unknown }>) => ({
    id,
    seq: 1,
    metadata: enc(meta),
    metadataVersion: 1,
    agentState: extra.agentState ? enc(extra.agentState) : null,
    agentStateVersion: extra.agentState ? 1 : 0,
    dataEncryptionKey: null,
    active: extra.active ?? true,
    archived: extra.archived ?? false,
    lifecycleStateCleartext: extra.archived ? "archived" : "running",
    activeAt: now - (extra.ago ?? 0),
    createdAt: now - 3 * 24 * 60 * min,
    updatedAt: now - (extra.ago ?? 0),
    lastSeq: extra.lastSeq ?? 0,
  });

  const sessions = [
    mkSession("s1", { path: "/home/denys/src/app", homeDir: "/home/denys", host: "laptop", machineId: "m-laptop", flavor: "claude", model: "sonnet", permissionMode: "default", clientProfileId: "anthropic", summary: { text: "Fix flaky login test" }, claudeModels: [{ id: "default", name: "Default", efforts: [] }, { id: "opus", name: "Opus", efforts: ["low", "medium", "high"] }, { id: "sonnet", name: "Sonnet", efforts: ["low", "medium", "high"] }, { id: "haiku", name: "Haiku", efforts: [] }] }, { lastSeq: demoRecords.length + 1, agentState: demoAgentState }),
    mkSession("s2", { path: "/workspace/happy-web", host: "happy-daemon", machineId: "m-k8s", flavor: "codex", model: "gpt-5.5", codexCyberAccess: { requested: "", source: "machine", machine: "", state: "off", detail: "The machine uses automatic access selection." }, runtimeType: "kubernetes", repoUrl: "https://github.com/acme/happy-web", summary: { text: "Build the web client" } }, { ago: 2 * min }),
    mkSession("s3", { path: "/workspace/infra", host: "happy-daemon", machineId: "m-k8s", flavor: "claude", runtimeType: "kubernetes", repoUrl: "https://github.com/acme/infra", summary: { text: "Terraform drift report" }, inbox: [
      { id: "i-drift", kind: "goal_reached", subject: "Drift report is ready: 3 resources changed outside Terraform", body: "I compared the state with the live account and wrote the report to `docs/drift-2026-11.md`.\n\n- **2** security group rules added by hand\n- **1** S3 bucket policy edited in the console\n\nNothing was changed; the PR only adds the report.", sessionId: "s3", createdAt: now - 38 * min },
    ] }, { ago: 40 * min, active: false }),
    mkSession("s4", { path: "/home/denys/notes", homeDir: "/home/denys", host: "laptop", machineId: "m-laptop", flavor: "claude", summary: { text: "Weekly notes cleanup" }, lifecycleState: "archived", lifecycleStateError: "auto-restart failed: claude exited with status 1 right after launch" }, { archived: true, active: false, ago: 2 * 24 * 60 * min }),
    mkSession("s6", { path: "/root/pmos-gt-p5110", homeDir: "/root", host: "happy", machineId: "m-laptop", flavor: "claude", model: "opus", repoUrl: "https://github.com/acme/pmos-gt-p5110", summary: { text: "pmos-galaxy" }, todos: opsTodos }, { lastSeq: opsRecords.length + 1, agentState: opsAgentState }),
    mkSession("s5", { path: "/workspace/old", host: "happy-daemon", machineId: "m-k8s", flavor: "codex", runtimeType: "kubernetes", summary: { text: "Spike: websocket fallback" }, lastTurn: { text: "The fallback works; branch pushed.", updatedAt: now - 6 * 24 * 60 * min } }, { archived: true, active: false, ago: 6 * 24 * 60 * min }),
    // Real-ish load: one busy repo, long titles, a sub-agent, k8s pod states, a deep archive.
    ...realisticSessions(),
  ];

  // The ops session runs close to a full context window (the meter's red state).
  // The demo session ends its turn with Claude's result: its modelUsage
  // reports the real window (the meter's "reported" source).
  const demo = [...demoRecords, { role: "agent", content: { type: "output", data: { type: "result", subtype: "success", modelUsage: { "claude-sonnet-4-5": { contextWindow: 1_000_000 }, "claude-haiku-4-5": { contextWindow: 200_000 } } } } }];
  const ops = [...opsRecords, { role: "agent", content: { type: "output", data: { type: "assistant", message: { model: "claude-opus-4-5", content: [], usage: { input_tokens: 1_200, cache_read_input_tokens: 182_000 } } } } }];
  function realisticSessions() {
    const web = { host: "happy-daemon", machineId: "m-k8s", runtimeType: "kubernetes", repoUrl: "git@github.com:acme/happy-web.git" };
    const local = { homeDir: "/home/denys", host: "laptop", machineId: "m-laptop" };
    const out = [
      mkSession("r1", { ...web, path: "/workspace/happy-web-r1", flavor: "claude", podPhase: "Running", summary: { text: "Make the session list virtualizer keep group headers sticky while scrolling on Android Chrome" } }, { ago: 4 * min }),
      mkSession("r2", { ...web, path: "/workspace/happy-web-r2", flavor: "claude", parentSessionId: "r1", summary: { text: "Audit CSS modules for hard-coded colours" } }, { ago: 6 * min }),
      mkSession("r3", { ...web, path: "/workspace/happy-web-r3", flavor: "codex", podPhase: "Pending", summary: { text: "Bump Mantine to 9 and fix the breaking changes in Menu and Modal" } }, { ago: 1 * min }),
      mkSession("r4", { ...local, path: "/home/denys/src/happy-cli-go", flavor: "claude", repoUrl: "https://github.com/acme/happy-cli-go", summary: { text: "Investigate why the daemon drops the websocket after laptop sleep and reconnects twice" }, inbox: [
        { id: "i-sleep", kind: "question", subject: "Should the daemon reconnect immediately after resume, or wait for the network?", body: "Both reconnects come from the resume handler **and** the ping timeout firing at once.\n\nI can either reconnect immediately on resume (fast, but fails while Wi-Fi is still coming up) or wait for the first successful DNS lookup (slower, but one clean reconnect).", options: ["Reconnect immediately", "Wait for the network"], sessionId: "r4", createdAt: now - 2 * 60 * min },
      ] }, { ago: 3 * 60 * min, active: false }),
      mkSession("r5", { ...web, path: "/workspace/happy-web-r5", flavor: "claude", podPaused: true, summary: { text: "Phone push navigation polish" }, inbox: [
        { id: "i-push", kind: "blocked", subject: "I need a GitHub token with workflow scope to push the CI change", body: "The push was rejected: updating `.github/workflows/e2e.yml` needs the `workflow` scope.", sessionId: "r5", createdAt: now - 25 * 60 * min },
      ] }, { ago: 26 * 60 * min, active: false }),
      mkSession("r6", { ...local, path: "/home/denys/src/dotfiles", flavor: "opencode", summary: { text: "Port nvim config to lazy.nvim" } }, { ago: 3 * 24 * 60 * min, active: false }),
    ];
    const titles = ["Fix CSP violation in the e2e smoke test", "Rename SessionItem fields to match the server", "Write the crypto vectors script", "Speed up initial sync for 1600 sessions", "Drop the legacy secretbox path", "Add Renovate config"];
    for (let i = 0; i < 18; i++) {
      const meta = i % 3 === 0 ? { ...local, path: "/home/denys/src/app", flavor: "claude" } : { ...web, path: `/workspace/happy-web-a${i}`, flavor: i % 2 ? "codex" : "claude" };
      out.push(mkSession(`a${i}`, { ...meta, summary: { text: titles[i % titles.length]! } }, { archived: true, active: false, ago: (8 + i * 3) * 24 * 60 * min }));
    }
    return out;
  }

  const messages: Record<string, { id: string; seq: number; localId: string | null; createdAt: number; content: string }[]> = {
    s1: demo.map((r, i) => ({ id: `m${i + 1}`, seq: i + 1, localId: null, createdAt: now - (demo.length - i) * 20_000, content: JSON.stringify({ t: "encrypted", c: enc(r) }) })),
    s6: ops.map((r, i) => ({ id: `o${i + 1}`, seq: i + 1, localId: null, createdAt: now - (ops.length - i) * 15_000, content: JSON.stringify({ t: "encrypted", c: enc(r) }) })),
  };

  // The synced account settings:
  // the built-in Anthropic profile plus a user-defined Z.AI GLM gateway whose
  // key is a daemon-side reference.
  const accountSettings = {
    schemaVersion: 3,
    profiles: [
      {
        id: "zai-work",
        name: "Z.AI GLM (work)",
        description: "GLM Coding Plan",
        environmentVariables: [
          { name: "ANTHROPIC_BASE_URL", value: "https://api.z.ai/api/anthropic" },
          { name: "ANTHROPIC_AUTH_TOKEN", value: "${Z_AI_AUTH_TOKEN:-}" },
          { name: "API_TIMEOUT_MS", value: "3000000" },
        ],
        defaultModelMode: "glm-5.1",
        models: ["glm-5.1", "glm-4.7", "glm-4.5-air"],
        compatibility: { claude: true, codex: false, agy: false, pi: true },
        isBuiltIn: false,
      },
    ],
    lastUsedProfilesByAgent: { claude: "anthropic" },
    favoriteModelsByProfile: {},
    codexFastMode: false,
    // A key this client does not know: edits must keep it.
    viewInline: true,
  };
  // The blob behind GET/POST /v1/account/settings (compare-and-swap).
  const settings = { doc: accountSettings as Record<string, unknown>, version: 7 };

  // Account KV (session folders live here); values are base64.
  const kv = new Map<string, { value: string; version: number }>();
  async function sealFolders(doc: FolderDoc): Promise<string> {
    const fk = nacl.randomBytes(32);
    const data = encodeBase64(await encryptDataKeyJson(doc, await importAesKey(fk)));
    const env = { v: 1, keys: { legacy: encodeBase64(encryptLegacyJson({ k: encodeBase64(fk) }, secret)) }, data };
    return encodeBase64(new TextEncoder().encode(JSON.stringify(env)));
  }

  /** Image blobs by id; `blobMisses` answers that many reads with 404 first. */
  const blobs = new Map<string, Buffer>();
  const blobReads: string[] = [];
  const state = { blobMisses: 0 };

  const sent: { sessionId: string; localId: string; record: unknown }[] = [];
  const rpcCalls: { method: string; params: unknown }[] = [];
  const archives: { sessionId: string; archived: boolean }[] = [];
  /** Device link approvals (POST /v1/auth/response, /v1/auth/account/response). */
  const approvals: { path: string; publicKey: string; response: string }[] = [];
  let socketAuth: unknown = null;
  /** While false the socket server is unreachable: open links drop, new ones are refused. */
  let socketUp = true;
  const links = new Set<WebSocketRoute>();

  async function install(page: Page, opts: MockOptions = {}) {
    const seed = opts.folders === undefined ? MOCK_FOLDERS : opts.folders;
    if (seed) kv.set("session-folders", { value: await sealFolders(seed), version: 1 });
    await page.route(`${MOCK_SERVER}/**`, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      if (url.pathname === "/v1/auth") {
        const { publicKey, challenge, signature, mustExist } = req.postDataJSON() as Record<string, string | boolean>;
        const key = decodeBase64(publicKey as string);
        expect(mustExist).toBe(true);
        expect(nacl.sign.detached.verify(decodeBase64(challenge as string), decodeBase64(signature as string), key)).toBe(true);
        if (publicKey !== encodeBase64(nacl.sign.keyPair.fromSeed(secret).publicKey)) return route.fulfill({ status: 404, json: { code: 5, message: "no account for this key" } });
        return json({ success: true, token: MOCK_TOKEN, userId: "u1" });
      }
      if (url.pathname === "/v1/auth/account/request") {
        const { publicKey } = req.postDataJSON() as { publicKey: string };
        return json({ state: "authorized", token: MOCK_TOKEN, response: encodeBase64(encryptForPublicKey(secret, decodeBase64(publicKey))) });
      }
      expect(req.headers().authorization).toBe(`Bearer ${MOCK_TOKEN}`);
      if (url.pathname === "/v2/sessions") {
        const lite = url.searchParams.get("omit")?.split(",").includes("metadata");
        return json({ sessions: lite ? sessions.map((s) => ({ ...s, metadata: "", agentState: null, dataEncryptionKey: null })) : sessions, nextCursor: null, hasNext: false });
      }
      if (url.pathname === "/v2/sessions/active") return json({ sessions: sessions.filter((s) => s.active && !s.archived) });
      if (url.pathname === "/v3/query/sessions/active") {
        const { known = {} } = req.postDataJSON() as { known?: Record<string, { metadataVersion?: number; agentStateVersion?: number }> };
        const rows = sessions.filter((s) => s.active && !s.archived);
        return json({
          sessions: rows.map((s) => ({
            ...s,
            ...(known[s.id]?.metadataVersion === s.metadataVersion && { metadata: "", dataEncryptionKey: null }),
            ...(s.agentState && known[s.id]?.agentStateVersion === s.agentStateVersion && { agentState: "" }),
          })),
        });
      }
      if (url.pathname === "/v1/machines") return json(machines);
      const machineId = url.pathname.match(/^\/v1\/machines\/([^/]+)$/)?.[1];
      if (machineId && req.method() === "DELETE") {
        const i = machines.findIndex((m) => m.id === decodeURIComponent(machineId));
        if (i >= 0) machines.splice(i, 1);
        return json({ ok: true });
      }
      if ((url.pathname === "/v1/auth/response" || url.pathname === "/v1/auth/account/response") && req.method() === "POST") {
        approvals.push({ path: url.pathname, ...(req.postDataJSON() as { publicKey: string; response: string }) });
        return json({ success: true });
      }
      const kvKey = url.pathname.match(/^\/v1\/kv\/(.+)$/);
      if (kvKey && req.method() === "GET") {
        const e = kv.get(decodeURIComponent(kvKey[1]!));
        return e ? json({ key: kvKey[1], ...e }) : route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
      }
      if (url.pathname === "/v1/kv" && req.method() === "POST") {
        const { mutations } = req.postDataJSON() as { mutations: { key: string; value: string; version: number }[] };
        const conflicts = mutations.filter((m) => (kv.get(m.key)?.version ?? -1) !== m.version);
        if (conflicts.length) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ success: false, errors: conflicts.map((m) => ({ key: m.key, error: "version-mismatch", ...kv.get(m.key) })) }) });
        const results = mutations.map((m) => {
          const version = (kv.get(m.key)?.version ?? 0) + 1;
          kv.set(m.key, { value: m.value, version });
          return { key: m.key, version };
        });
        return json({ success: true, results });
      }
      if (url.pathname === "/v1/account/settings" && req.method() === "GET") return json({ settings: enc(settings.doc), settingsVersion: settings.version });
      if (url.pathname === "/v1/account/settings" && req.method() === "POST") {
        const body = req.postDataJSON() as { settings: string; expectedVersion: number };
        if (body.expectedVersion !== settings.version) return json({ success: false, error: "version-mismatch", currentVersion: settings.version, currentSettings: enc(settings.doc) });
        settings.doc = dec(body.settings) as Record<string, unknown>;
        settings.version++;
        return json({ success: true, version: settings.version });
      }
      if (url.pathname === "/v1/usage/query" && req.method() === "POST") {
        const body = (req.postDataJSON() ?? {}) as { groupBy?: string };
        const groupBy = body.groupBy === "hour" ? "hour" : "day";
        const nowSec = Math.floor(Date.now() / 1000);
        const step = groupBy === "hour" ? 3600 : 86_400;
        const base = Math.floor(nowSec / step) * step;
        const pts =
          groupBy === "hour"
            ? [
                { timestamp: base - 3 * step, tokens: { total: 48_200, input: 32_000, output: 6_200, cache_read: 10_000 }, cost: { total: 0.42 }, reportCount: 2 },
                { timestamp: base - step, tokens: { total: 91_400, input: 54_000, output: 12_400, cache_read: 25_000 }, cost: { total: 0.86 }, reportCount: 3 },
                { timestamp: base, tokens: { total: 63_100, input: 41_100, output: 8_000, cache_read: 14_000 }, cost: { total: 0.54 }, reportCount: 2 },
              ]
            : [
                { timestamp: base - 2 * step, tokens: { total: 420_000, input: 240_000, output: 55_000, cache_read: 125_000 }, cost: { total: 3.15 }, reportCount: 5 },
                { timestamp: base - step, tokens: { total: 685_000, input: 390_000, output: 85_000, cache_read: 210_000 }, cost: { total: 5.4 }, reportCount: 8 },
                { timestamp: base, tokens: { total: 512_000, input: 295_000, output: 67_000, cache_read: 150_000 }, cost: { total: 4.05 }, reportCount: 6 },
              ];
        return json({ usage: pts, groupBy, totalReports: pts.reduce((a, p) => a + p.reportCount, 0) });
      }
      const m = url.pathname.match(/^\/v3\/sessions\/([^/]+)\/messages$/);
      if (m && req.method() === "GET") {
        const after = Number(url.searchParams.get("after_seq") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const rest = (messages[m[1]!] ?? []).filter((x) => x.seq > after);
        return json({ messages: rest.slice(0, limit), hasMore: rest.length > limit });
      }
      if (m && req.method() === "POST") {
        const body = req.postDataJSON() as { messages: { content: string; localId: string }[] };
        for (const x of body.messages) sent.push({ sessionId: m[1]!, localId: x.localId, record: await parsePlain(decryptLegacyBytes(decodeBase64(x.content), secret)) });
        return json({ messages: body.messages.map((x, i) => ({ id: `n${sent.length}-${i}`, seq: 1000 + sent.length + i, localId: x.localId, createdAt: Date.now() })) });
      }
      const blobId = url.pathname.match(/^\/v3\/sessions\/[^/]+\/blobs\/([0-9a-f]{64})$/)?.[1];
      if (blobId && req.method() === "PUT") {
        blobs.set(blobId, req.postDataBuffer()!);
        return route.fulfill({ status: 204 });
      }
      if (url.pathname === "/v3/query/blob") {
        const { id } = req.postDataJSON() as { id: string };
        blobReads.push(id);
        const body = state.blobMisses-- > 0 ? undefined : blobs.get(id);
        return body ? route.fulfill({ status: 200, contentType: "application/octet-stream", body }) : route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
      }
      const a = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/archive$/);
      if (a) {
        archives.push({ sessionId: a[1]!, archived: (req.postDataJSON() as { archived: boolean }).archived });
        return json({ success: true });
      }
      const md = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/metadata$/);
      if (md) return json({ result: "success", version: 2 });
      const one = url.pathname.match(/^\/v1\/sessions\/([^/]+)$/);
      const row = one && sessions.find((s) => s.id === one[1]);
      if (row && req.method() === "DELETE") return json({ success: true });
      if (row) return json({ session: row });
      return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not mocked"}' });
    });

    await page.routeWebSocket(/\/v1\/updates\//, (ws) => {
      if (!socketUp) return void ws.close();
      links.add(ws);
      // As the server does; without them the client drops the link after a minute.
      const beat = setInterval(() => ws.send("2"), 15_000);
      page.once("close", () => clearInterval(beat));
      ws.onClose(() => {
        clearInterval(beat);
        links.delete(ws);
      });
      ws.send(`0${JSON.stringify({ sid: "eio", upgrades: [], pingInterval: 15_000, pingTimeout: 45_000, maxPayload: 1e6 })}`);
      ws.onMessage((raw) => {
        const msg = String(raw);
        if (msg.startsWith("40")) {
          socketAuth = JSON.parse(msg.slice(2));
          ws.send(`40${JSON.stringify({ sid: "sock" })}`);
          // Mark s1 as thinking so status/abort UI shows up.
          ws.send(`42${JSON.stringify(["ephemeral", { type: "alive-batch", sessions: [{ id: "s1", activeAt: Date.now(), thinking: true }, { id: "s2", activeAt: Date.now(), thinking: false }, { id: "s6", activeAt: Date.now(), thinking: true }, ...(opts.thinking ?? []).map((id) => ({ id, activeAt: Date.now(), thinking: true })), ...(opts.background ?? []).map((id) => ({ id, activeAt: Date.now(), thinking: false, background: 5 }))] }])}`);
          return;
        }
        // Event with ack: 42<ackId>["rpc-call",{...}]
        const ev = msg.match(/^42(\d+)(.*)$/);
        if (!ev) return;
        const [name, data] = JSON.parse(ev[2]!) as [string, { method: string; params: string }];
        if (name === "ping") return ws.send(`43${ev[1]}[{}]`);
        if (name === "machine-update-metadata") {
          const u = data as unknown as { machineId: string; metadata: string; expectedVersion: number };
          const m = machines.find((x) => x.id === u.machineId);
          if (!m) return ws.send(`43${ev[1]}${JSON.stringify([{ result: "error", message: "machine not found" }])}`);
          if (m.metadataVersion !== u.expectedVersion) return ws.send(`43${ev[1]}${JSON.stringify([{ result: "version-mismatch", version: m.metadataVersion, metadata: m.metadata }])}`);
          Object.assign(m, { metadata: u.metadata, metadataVersion: m.metadataVersion + 1 });
          return ws.send(`43${ev[1]}${JSON.stringify([{ result: "success", version: m.metadataVersion, metadata: m.metadata }])}`);
        }
        if (name !== "rpc-call") return;
        const params = dec(data.params);
        rpcCalls.push({ method: data.method, params });
        const bare = data.method.slice(data.method.indexOf(":") + 1);
        if (opts.unregistered?.includes(bare)) {
          return ws.send(`43${ev[1]}${JSON.stringify([{ ok: false, error: `no handler registered for ${data.method}`, code: "handler_offline" }])}`);
        }
        const handler = opts.rpc?.[data.method] ?? opts.rpc?.[bare] ?? defaultRpc[data.method] ?? defaultRpc[bare];
        // Handlers may return a promise (e.g. one that never settles, to hold a transfer open).
        void Promise.resolve(handler?.(params)).then((result) => {
          const ack = handler ? { ok: true, result: enc(result) } : { ok: false, error: "method not mocked", code: "method_unsupported" };
          ws.send(`43${ev[1]}${JSON.stringify([ack])}`);
        });
      });
    });
  }

  // Machine updates: a daemon one release behind, Claude Code behind, Codex
  // current. An update request leaves its job running.
  const daemon = { version: "0.42.0", latestVersion: "0.43.1", updateAvailable: true, canUpdate: true, installMethod: "release", updateStatus: "idle" };
  const providers = [
    { provider: "perplexity", installed: true, version: "2026.12.27.1798391080+644baad", updateAvailable: false, canUpdate: false, installMethod: "native", updateStatus: "idle" },
    { provider: "codex", installed: true, version: "0.61.0", latestVersion: "0.61.0", updateAvailable: false, canUpdate: true, installMethod: "npm", updateStatus: "idle" },
    { provider: "claude", installed: true, version: "2.1.3", latestVersion: "2.1.7", updateAvailable: true, canUpdate: true, installMethod: "native", updateStatus: "idle" },
  ];
  // Antigravity sign-in on a Kubernetes daemon: the code "4/0Agood" works.
  let agySignedIn = false;
  let claudeSignedIn = false;
  let codexSignedIn = false;
  let codexPolls = 0;
  let perplexityPolls = 0;
  const agyStatus = (status: string, error = "") => ({ flowId: "", status, success: !error, authenticated: status === "authenticated", error });
  // Providers shared with the cluster's agents; the laptop cannot nest sessions.
  let shared: { id: string; name: string; revision: string }[] = [];
  const sharedReply = () => ({ success: true, supported: true, providers: shared.map(({ id, name, revision }) => ({ id, name, revision })) });
  // Volumes stopped sessions left on the cluster's nodes.
  const gb = 1024 ** 3;
  const hour = 60 * min;
  let volumes = [
    { sessionId: "s3", node: "talos-21", createdAt: now - 2 * hour, lastActiveAt: now - 40 * min, deleteAt: now + 5.3 * hour, sizeBytes: 9.4 * gb },
    { sessionId: "s5", node: "talos-21", createdAt: now - 7 * hour, lastActiveAt: now - 6 * hour, deleteAt: now - min, sizeBytes: 21.6 * gb },
    { sessionId: "r5", node: "talos-21", createdAt: now - 30 * hour, lastActiveAt: now - 26 * hour, deleteAt: now + 46 * hour },
    { sessionId: "a1", node: "talos-23", createdAt: now - 40 * 24 * hour, lastActiveAt: now - 39 * 24 * hour, sizeBytes: 1.2 * gb },
  ].map((v) => ({ ...v, claim: `happy-session-${v.sessionId}-workspace`, gone: false }));
  const defaultRpc: Record<string, RpcHandler> = {
    "session-workspaces-list": () => ({ success: true, supported: true, workspaces: volumes, nodes: [{ name: "talos-21", freeBytes: 32 * 1024 }, { name: "talos-23", freeBytes: 152 * gb }], unidentified: 2 }),
    "session-workspace-delete": (p) => {
      const { claim } = p as { claim: string };
      if (claim.includes("-r5-")) return { success: false, error: "the session is running again; stop it first" };
      volumes = volumes.filter((v) => v.claim !== claim);
      return { success: true };
    },
    "session-providers-list": () => ({ success: true, supported: false, providers: [] }),
    "m-k8s:session-providers-list": sharedReply,
    "m-k8s:session-provider-share": (p) => {
      const { provider } = p as { provider: (typeof shared)[number] };
      shared = [...shared.filter((x) => x.id !== provider.id), provider];
      return sharedReply();
    },
    "m-k8s:session-provider-unshare": (p) => {
      shared = shared.filter((x) => x.id !== (p as { id: string }).id);
      return sharedReply();
    },
    "agy-auth-status": () => agyStatus(agySignedIn ? "authenticated" : "signed_out"),
    "agy-auth-begin": () => ({ flowId: "agy-flow", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?client_id=demo&state=s", expiresAt: "0", status: "waiting_for_response" }),
    "agy-auth-complete": (p) => {
      if ((p as { authResponse?: string }).authResponse !== "4/0Agood") return agyStatus("failed", "Google rejected the authorization code; start the sign-in again");
      agySignedIn = true;
      return agyStatus("authenticated");
    },
    "agy-auth-cancel": () => agyStatus("cancelled"),
    // Perplexity: a link and a code to compare; signed in on the second status poll.
    "perplexity-auth-status": (p) => {
      const account = { status: "authenticated", authenticated: true, email: "dev@example.com" };
      if (!(p as { flowId?: string }).flowId) return perplexityPolls >= 2 ? account : { status: "signed_out" };
      return ++perplexityPolls < 2 ? { flowId: "pplx-flow", status: "waiting_for_user" } : { flowId: "pplx-flow", ...account };
    },
    "perplexity-auth-begin": () => ({ flowId: "pplx-flow", status: "waiting_for_user", verificationUrl: "https://www.perplexity.ai/api/oauth2/authorize?state=s#cli_intent=device_access", userCode: "WXYZ-5678", expiresAt: 0 }),
    "perplexity-auth-cancel": () => ({ flowId: "pplx-flow", status: "cancelled" }),
    // Claude: same paste-code flow; the code "good#state" works.
    "claude-auth-status": () => agyStatus(claudeSignedIn ? "authenticated" : "signed_out"),
    "claude-auth-begin": () => ({ flowId: "claude-flow", authorizationUrl: "https://claude.com/cai/oauth/authorize?code=true&state=s", expiresAt: "0", status: "waiting_for_response" }),
    "claude-auth-complete": (p) => {
      if ((p as { authResponse?: string }).authResponse !== "good#state") return agyStatus("failed", "Claude rejected the code; start the sign-in again");
      claudeSignedIn = true;
      return agyStatus("authenticated");
    },
    "claude-auth-cancel": () => agyStatus("cancelled"),
    // Codex: device code; the flow completes on its second status poll.
    "codex-auth-status": (p) => {
      if (!(p as { flowId?: string }).flowId) return codexSignedIn ? { status: "authenticated", authenticated: true, email: "dev@example.com", planType: "pro" } : { status: "signed_out" };
      codexPolls++;
      if (codexPolls < 2) return { flowId: "codex-flow", status: "waiting_for_user" };
      codexSignedIn = true;
      return { flowId: "codex-flow", status: "authenticated", authenticated: true, email: "dev@example.com", planType: "pro" };
    },
    "codex-auth-begin": () => {
      codexPolls = 0;
      return { flowId: "codex-flow", status: "waiting_for_user", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", expiresAt: 0 };
    },
    "codex-auth-cancel": () => ({ flowId: "codex-flow", status: "cancelled" }),
    "get-daemon-version": () => ({ success: true, daemon }),
    "update-daemon": () => ({ success: true, daemon: Object.assign(daemon, { updateStatus: "running" }) }),
    "get-provider-versions": () => ({ success: true, providers }),
    "update-provider": (p) => {
      const hit = providers.find((x) => x.provider === (p as { provider: string }).provider)!;
      return { success: true, provider: Object.assign(hit, { updateStatus: "running" }) };
    },
    abort: () => ({ success: true, message: "aborted" }),
    permission: () => ({ success: true }),
    "secret-input-respond": () => ({ success: true, waiting: false }),
    "stop-session": () => ({ message: "stopped" }),
    "session-startup-resume-set": (p) => {
      const { enabled, message } = p as { enabled: boolean; message: string };
      return { ok: true, enabled, message: enabled ? message.trim() || "continue" : "", metadataVersion: 1 };
    },
    "session-limit-resume-set": (p) => ({ ok: true, enabled: (p as { enabled: boolean }).enabled, metadataVersion: 1 }),
    "spawn-happy-session": (p) => {
      const req = p as { sessionId?: string; directory?: string; isRestore?: boolean; profileId?: string; model?: string };
      // A restore replaces the process; the daemon records the new routing.
      const row = req.isRestore ? sessions.find((x) => x.id === req.sessionId) : undefined;
      if (row) {
        const meta = dec(row.metadata) as Record<string, unknown>;
        row.metadata = enc({ ...meta, clientProfileId: req.profileId, model: req.model });
        row.metadataVersion++;
      }
      return { type: "success", sessionId: req.sessionId || "s-new", directory: req.directory || "/workspace/new" };
    },
    "repo-branches": (p) => {
      const { repoUrl = "", ref } = p as { repoUrl?: string; ref?: string };
      const repo = repoUrl.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
      if (!repo.startsWith("acme/")) return { success: false, notFound: true, error: `repository ${repo} was not found, or this machine's GitHub token cannot read it` };
      const branches = ["main", "dev", "feat/web-client", "fix/flaky-login", "release/1.4"];
      return { success: true, repo, defaultBranch: "main", branches, truncated: false, ...(ref ? { refExists: branches.includes(ref) } : {}) };
    },
    ping: () => ({}),
    // s1's working directory (/home/denys/src/app).
    listDirectory: (p) => {
      const path = (p as { path: string }).path;
      const t = now - 3 * 60 * min;
      const tree: Record<string, { name: string; type: string; size: number; modified: number }[]> = {
        "/home/denys/src/app": [
          { name: ".github", type: "directory", size: 0, modified: t - 9 * 24 * 60 * min },
          { name: "dist", type: "directory", size: 0, modified: now - 4 * min },
          { name: "src", type: "directory", size: 0, modified: now - 12 * min },
          { name: "README.md", type: "file", size: 4_812, modified: t },
          { name: "package.json", type: "file", size: 1_204, modified: t },
          { name: "app.sock", type: "other", size: 0, modified: now - min },
        ],
        "/home/denys/src/app/dist": [
          { name: "assets", type: "directory", size: 0, modified: now - 4 * min },
          { name: "app-release.apk", type: "file", size: 48_211_604, modified: now - 4 * min },
          { name: "coverage.html", type: "file", size: 2_400_000, modified: now - 5 * min },
          { name: "index.html", type: "file", size: 912, modified: now - 4 * min },
          { name: "screenshot.png", type: "file", size: Math.floor((DEMO_IMAGE.length * 3) / 4), modified: now - 4 * min },
          { name: "trace.zip", type: "file", size: 9_000_000_000, modified: now - 6 * min },
          { name: "firmware.bin", type: "file", size: BIG_FILE_SIZE, modified: now - 6 * min },
        ],
      };
      const entries = tree[path];
      return entries ? { success: true, entries } : { success: false, error: `open ${path}: no such file or directory` };
    },
    readFile: (p) => ({ success: true, content: (p as { path: string }).path.endsWith(".png") ? DEMO_IMAGE : btoa("<!doctype html><title>app</title>") }),
    writeFile: () => ({ success: true, hash: "0".repeat(64) }),
    // The download paths' `stat`, `wc -c` and `dd skip=N` chunk commands (path on stdin) over
    // MOCK_FILES; `stat` also knows what `listDirectory` lists.
    bash: (p) => {
      const { command, stdin } = p as { command: string; stdin?: string };
      const path = (stdin ?? "").trim();
      const file = MOCK_FILES[path];
      const ok = (stdout: string) => ({ success: true, stdout, stderr: "", exitCode: 0 });
      if (command.includes("stat -L")) {
        const slash = path.lastIndexOf("/");
        const { entries } = defaultRpc.listDirectory!({ path: path.slice(0, slash) }) as { entries?: { name: string; size: number }[] };
        const size = file?.size ?? entries?.find((e) => e.name === path.slice(slash + 1))?.size;
        if (size !== undefined) return ok(`${size} 1 then\n`);
      }
      if (command.includes("seek=")) return ok(""); // an upload chunk
      if (!file) return command.includes("read -r f") ? { success: false, stdout: "", stderr: "no such file", exitCode: 1 } : ok("");
      if (command.includes("wc -c")) return ok(`${file.size}\n`);
      const skip = /skip=(\d+)/.exec(command);
      if (!skip) return ok("");
      const start = Number(skip[1]) * MOCK_CHUNK;
      return ok(file.read(start, Math.min(MOCK_CHUNK, file.size - start)).toString("base64"));
    },
    "get-claude-usage-limits": () => ({
      success: true,
      data: JSON.stringify({
        five_hour: { utilization: 42, resets_at: new Date(Date.now() + 134 * min).toISOString() },
        seven_day: { utilization: 63, resets_at: new Date(Date.now() + 3 * 24 * 60 * min).toISOString() },
        seven_day_opus: { utilization: 88, resets_at: new Date(Date.now() + 3 * 24 * 60 * min).toISOString() },
        extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 12.5, utilization: 25 },
        cedar_ember: {
          eligible: true,
          grants: [
            { type: "weekly", resets_left: 1, gives_back_weekly: false, ends_at: new Date(Date.now() + 26.5 * 60 * min).toISOString() },
            { type: "full", resets_left: 3, gives_back_weekly: true, ends_at: new Date(Date.now() + 75 * 24 * 60 * min).toISOString() },
          ],
        },
        limits: [
          { group: "weekly", percent: 88, resets_at: null, scope: { model: { display_name: "Opus" } } },
          { group: "weekly", percent: 31, resets_at: new Date(Date.now() + 5 * 24 * 60 * min).toISOString(), scope: { model: { display_name: "Fable" } } },
        ],
      }),
      error: "",
    }),
    "get-codex-usage": () => ({
      success: true,
      data: {
        plan_type: "prolite",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_after_seconds: 7200, reset_at: Math.floor(Date.now() / 1000) + 7200 },
          secondary_window: { used_percent: 54, limit_window_seconds: 604800, reset_after_seconds: 259200, reset_at: Math.floor(Date.now() / 1000) + 259200 },
        },
        credits: { has_credits: true, unlimited: false, balance: "61149.300653000" },
      },
      error: "",
    }),
    "get-codex-models": () => ({
      success: true,
      models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map((effort) => ({ effort })) },
        { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }], default_reasoning_level: "medium" },
        { slug: "gpt-5.5-codex-mini", display_name: "GPT-5.5 Codex Mini", visibility: "list", supported_reasoning_levels: ["medium", "high"], default_reasoning_level: "medium" },
        { slug: "internal-eval", display_name: "Internal", visibility: "hide" },
      ],
    }),
    "get-perplexity-models": () => ({ success: true, models: [{ id: "test-mode", name: "Test Mode" }] }),
    "get-agy-models": () => ({
      success: true,
      models: [
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
        { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
      ],
    }),
    "get-agy-usage": () => ({
      success: true,
      data: {
        tier: "Google AI Pro",
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.74, resetTime: new Date(Date.now() + 6 * 24 * 60 * min).toISOString() },
              { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.67, resetTime: new Date(Date.now() + 210 * min).toISOString() },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.78, resetTime: new Date(Date.now() + 5 * 24 * 60 * min).toISOString() },
              { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.92, resetTime: new Date(Date.now() + 280 * min).toISOString() },
            ],
          },
        ],
      },
      error: "",
    }),
  };

  function updateMetadata(id: string, meta: Record<string, unknown> & { lifecycleState: string }) {
    const row = sessions.find((s) => s.id === id)!;
    row.metadata = enc(meta);
    row.lifecycleStateCleartext = meta.lifecycleState;
    const metadata = { value: row.metadata, version: ++row.metadataVersion };
    for (const ws of links) ws.send(`42${JSON.stringify(["update", { t: "update-session", id, metadata }])}`);
  }

  async function setSocketUp(up: boolean) {
    socketUp = up;
    if (!up) await Promise.all([...links].map((l) => l.close()));
  }

  return { install, bash: defaultRpc.bash!, sent, blobs, blobReads, state, rpcCalls, archives, approvals, socketAuth: () => socketAuth, setSocketUp, updateMetadata, enc, dec, sessions, machines, messages, secret, kv, settings };
}

export function createMockWithReply(fullText: string) {
  const mock = createMock();
  const record = { role: "agent", content: { type: "codex", data: { type: "model-output", fullText } } };
  mock.messages.s2 = [{ id: "reply", seq: 1, createdAt: Date.now(), localId: null, content: mock.enc(record) }];
  mock.sessions.find((s) => s.id === "s2")!.lastSeq = 1;
  return mock;
}

/** Machines like a long-lived account's: dev builds, and many that went quiet. */
export function addOldMachines(mock: ReturnType<typeof createMock>) {
  const day = 24 * 60 * 60_000;
  const add = (id: string, displayName: string, host: string, happyCliVersion: string, days: number) =>
    mock.machines.push({ ...mock.machines[0]!, id, metadata: mock.enc({ host, displayName, happyCliVersion, spawnBackends: ["local"] }), active: days === 0, activeAt: Date.now() - days * day });
  add("m-phone", "pmos@dumpling (go)", "dumpling", "0.0.0-next+8e180684", 0);
  add("m-old", "dvitali@dc1 (go)", "dc1", "0.0.0-next+b335a3a4", 40);
  add("m-panther", "root@panther (go)", "panther", "0.0.0-next+8e180684", 55);
  add("m-surface", "dvitali@surface-pro-x (go)", "surface-pro-x", "0.0.0-next+e2912e60", 3);
  add("m-pod", "workspace@workspace-local-b4cc89798-vcnlq (go)", "workspace-local-b4cc89798-vcnlq", "dev", 12);
}

export function watchCsp(page: Page): string[] {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
  });
  page.on("pageerror", (e) => violations.push(`pageerror: ${e.message}`));
  return violations;
}

/** Links the browser through the mock and waits until the account is live
 * (socket authenticated, link screen gone). Layout-agnostic on purpose. */
export async function linkAndOpen(page: Page, mock: { socketAuth: () => unknown }) {
  await page.goto("/");
  await expect.poll(() => mock.socketAuth(), { timeout: 15_000 }).not.toBeNull();
  await expect(page.getByLabel("QR code")).toHaveCount(0);
}

/** A real touch drag right-to-left (CDP; needs `hasTouch`), so touch-action and
 * pointer events behave as on a phone. `hold` keeps the finger down and returns
 * a function that drags back and lifts it (nothing commits). */
export async function swipeLeft(page: Page, target: Locator, distance: number, hold = false): Promise<() => Promise<void>> {
  const box = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const y = box.y + box.height / 2;
  const x0 = box.x + box.width - 24;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y }] });
  await touch("touchStart", x0);
  for (let i = 1; i <= 12; i++) await touch("touchMove", x0 - (distance * i) / 12);
  if (!hold) await touch("touchEnd");
  return async () => {
    await touch("touchMove", x0);
    await touch("touchEnd");
  };
}

/** The list's search field: opened from the places, in the title's stead. */
export async function openSearch(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Search sessions" }).click();
  return page.getByRole("searchbox", { name: "Search sessions" });
}

/** Picks from the list's "⋯" menu. */
export async function listOption(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole("button", { name: "List options" }).click();
  await page.getByRole("menuitem", { name }).click();
}
