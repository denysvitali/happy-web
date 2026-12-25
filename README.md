# happy-web

A fast, lightweight web client for the [Happy](https://github.com/denysvitali/happy-cli-go)
server: link this browser from the Happy app, then follow, steer and start agent sessions
(Claude Code, Codex, OpenCode, …). It's a companion client, not a feature-parity rewrite of
`happy_flutter`.

Live: <https://happyw.denv.it> · UI snapshots of the latest build: <https://happyw.denv.it/screenshots/>

## Development

```sh
mise install          # node, pnpm (pinned in mise.toml)
pnpm install          # also enables the pre-commit hook (.githooks)
pnpm generate         # protobuf-es types from happy-cli-go (needs read access, see below)
pnpm dev              # http://localhost:5173
```

| Command | What it does |
| --- | --- |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | ESLint, `tsc --noEmit`, Vitest unit tests |
| `pnpm test:e2e` | Playwright smoke test against a mocked server (also fails on CSP violations) |
| `pnpm screenshots` | Renders key screens (desktop + mobile, light + dark) into `screenshots/` with an HTML gallery |

`test:e2e` and `screenshots` first run `scripts/e2e-setup.sh`: it generates `src/gen` if
missing, installs Playwright's headless Chromium and, when system libs are missing and
there is no root (agent containers), unpacks them plus fonts from Debian packages into
`$XDG_CACHE_HOME/happy-web/chromium-deps` (picked up by `playwright.config.ts`).
| `pnpm build` / `pnpm size` | Production build and the initial-JS size guardrail |
| `pnpm vectors` | Regenerates crypto test vectors from a sibling `happy-cli-go` checkout (needs Go) |

`src/gen` is generated, not committed. `buf.gen.yaml` pulls the protos from a pinned
`happy-cli-go` commit (`proto/server/v1`, `proto/rpc/v1`). happy-cli-go is private, so CI
needs a repository secret `HAPPY_CLI_GO_TOKEN` (fine-grained, contents: read).

## Following several sessions

On a phone, a bar at the bottom holds Home, Sessions, Inbox, Search and New. In the desktop
sidebar, Home, Sessions and Search sit in a row under the title. Tap **Sessions** while the
list is open for a menu: the two views below, then every folder and project to jump to, and
"Collapse all". A project closes from its header; closed, it still shows what waits or runs
inside. When three or more projects have had no news for three days, they fold into "Quiet for days"
below the others. Everything else (grouping, filters, archived sessions, "New folder…", "Catch me up") is in the
"⋯" menu. While a view is on, the title names it and "Show all" leaves it. **Unread** is also one tap
away: next to the title on a phone, the speech bubble in the sidebar.

**Needs you** collects approvals, questions and blockers across projects and collapsed
folders. Each session appears once. Open an Inbox request from this view to reply
directly. Reading it leaves it in the queue until you answer or mark it done.
**Unread** counts sessions with new chat replies. Both views exclude archived sessions.

On desktop, select a count on the overview to focus on that group. On a phone, tap
the chat title to switch sessions. Unsent text and images stay in memory while you
switch. Images are retained for up to five sessions and are cleared on reload.

Starting a local session shows other active sessions using the same directory on
that machine, based on session metadata. Separate checkouts and Kubernetes pods
are excluded.

## Inline visuals

Agent replies can include screenshots with Markdown such as
`![Updated charging dashboard](sandbox:/tmp/charging.png)`. Use the absolute
path on the session machine, with spaces encoded as `%20`. Happy reads the file
when you view the reply, so the session must be running and the file must still
exist. Images up to 64 MiB open in the same viewer as attachments.

To load a file only when clicked, omit the leading `!` as in
`[Preview the updated UI](sandbox:/tmp/view360.png)`. Links in agent replies
open images in the viewer, preview plain text up to 1 MiB, and offer any file up
to 8 GiB as a download.

For diagrams, use a fenced `mermaid` block. Happy renders it locally and keeps
the source available to copy. If rendering fails, the source stays visible.

```mermaid
flowchart LR
  Charger --> API --> Dashboard
```

## Keyboard shortcuts

`Cmd/Ctrl+K` command palette (sessions and actions), `?` cheat-sheet, `/` search sessions,
`N` new session, `[` / `]` previous/next visible session, `G` then `H` home, `Esc` back. Plain-key
shortcuts are ignored while typing or when a dialog is open (`src/components/palette/shortcuts.ts`).

## Installing as an app

A web manifest (`public/manifest.webmanifest`) plus icons make it installable: Android
Chrome → menu → *Install app*; iOS Safari → Share → *Add to Home Screen*. There is no
service worker on purpose (no offline cache to go stale; the app needs the server anyway).

## Pointing it at a server

The first screen asks for the server URL. It's prefilled from the build-time
`VITE_HAPPY_SERVER_URL` (repository variable `HAPPY_SERVER_URL` for the Pages build), and
the value you choose is stored in `localStorage`. Only `https://` URLs are accepted
(`http://localhost` in dev builds). Changing it reloads the page, because the CSP is
narrowed to that origin at startup.

Then open the Happy app → **Settings → Account → Link New Device** and scan the QR code.

## Security model

- **End-to-end encryption.** The server only stores ciphertext. Linking uses the
  account-auth request/approve flow: the browser shows `happy:///account?<ephemeral X25519
  public key>`, the app answers with `box(masterSecret)`, and the server returns a token.
  Session and machine payloads use AES-256-GCM data keys (sealed to the account content
  key) or legacy NaCl secretbox. Both paths are tested against vectors produced by the Go
  code and by Flutter's own key derivation.
- **Linking other devices** (Settings → Machines → Link a machine…, or the
  `<webapp>/terminal/connect#key=…` page `happy auth login --method web` opens; set the
  CLI's `HAPPY_WEBAPP_URL` to this app). A terminal (`happy://terminal?<key>`) gets the
  data-key answer `box(0x00 ‖ contentPublicKey)`, never the master secret; another browser
  or app (`happy:///account?<key>`) gets `box(masterSecret)`. Approving always takes a tap.
  "Forget" only unlists a machine (`DELETE /v1/machines/:id`); the server cannot revoke its
  token, and a running daemon registers it again.
- **Storage.** The master secret and token live in IndexedDB only, never in URLs,
  `localStorage` or logs. The same database caches the session list and the newest messages of
  recently opened chats (200 rows or 1 MB each, 40 MB in all) as the server's ciphertext rows, never
  decrypted data; ids, seqs and times are in the clear, as on the server. A second one holds up to
  100 MB of image ciphertext.
  **Forget this device** deletes both.
- **CSP** (meta tag): `default-src 'self'`, `script-src 'self'`, `style-src 'self'`,
  `connect-src` limited to `https:`/`wss:` and narrowed at startup to the configured server
  origin. No inline scripts or styles, no CDNs, no analytics. Mantine runs without runtime
  `<style>` injection (static CSS variables), and the e2e suite fails on any violation.
- **Rendering.** Decrypted content is branded `Decrypted<T>` and rendered as React text or
  `react-markdown` with raw HTML disabled. `dangerouslySetInnerHTML` is banned by lint.
- **Supply chain.** Exact dependency versions plus a lockfile, and Renovate (actions pinned
  by digest).

## Architecture

```
src/lib/crypto     base64, secretbox / AES-GCM / box primitives, key derivation, per-row cipher
src/lib/api        fetch client: protobuf-es for grpc-gateway routes, zod for compat routes
src/lib/realtime   socket.io (user-scoped), typed events, encrypted RPC
src/lib/sync       account orchestrator, session/machine decoding, chat reducer, spawn helpers,
                   provider profiles (the app's synced account settings, edited in place)
src/components     Mantine UI (shell, sessions, chat, new-session, session toolbar)
src/routes         link, overview, chat, /components-demo
e2e/               Playwright mocks (HTTP + socket.io), smoke test, screenshot capture
```

**Read state** (unread badges, Inbox read/done/replied) is cached per browser in
`localStorage` and shared between the user's browsers through the account KV key
`read-state`. Only apps read it, so it is a legacy secretbox under the master secret
(standard base64 of `nonce ‖ box`) of:

```json
{ "v": 1,
  "seen":  { "<sessionId>": 42 },
  "inbox": { "<sessionId>/<messageId>": { "read": true, "done": true, "reply": "…", "repliedAt": 0, "at": 0 } } }
```

It merges without coordination: `seen` takes the max per session, `inbox` keeps the entry
with the newest `at` (ms; a cleared entry stays as `{ "at": … }`). Writers re-apply on a
409, drop sessions they no longer list, keep at most 2000 Inbox entries, and never write a
document they can't read or whose `v` is newer. happy_flutter does not use it yet.

A mark costs ~43 bytes, nearly all of it the session's random id, so the document grows with
the session list and hardly compresses. A second key of the same format, `read-state-recent`,
holds the marks the big document lacks, plus `since` (ms, when the oldest of them got there).
Clients read both and merge them. A write puts all of those marks in the recent entry (~1 KB); once
they pass 8 KB or `since` is 15 minutes old, the merged `read-state` is written instead, and the
next recent write leaves out what it contained. Both are version-checked and a mark leaves the
recent entry only after an accepted `read-state` has it, so none is ever in neither. Tabs that
predate the recent entry see marks when they are folded. A hidden tab sends its marks with
`keepalive`, which the big document is too large for (64 KiB limit). An unreadable recent entry
is ignored and marks go straight to `read-state`.

**Session list sync** (`src/lib/sync/listCache.ts`): the lite `GET /v2/sessions?omit=lastMessage,agentState`
plus `POST /v3/query/sessions/active` (live sessions with their pending approvals;
`GET /v2/sessions/active` on older servers). Both requests name the versions already held
(`known`), and the server leaves those fields out. Rows are cached in IndexedDB, so a reload paints at once and refetches only
`changedSince` the newest row seen. Deltas never report deletions and new messages don't
move `updatedAt`, so each page load (and every 10 min) also runs an id check,
`omit=metadata,agentState,lastMessage`: every row's cheap columns, no ciphertext. It drops
deleted rows, refreshes `lastSeq`/flags and re-reads rows whose metadata version moved. A full
listing (~4 KB of encrypted metadata per session) runs only with an empty cache, or daily on
servers without `omit=metadata`. Refreshes are coalesced and never cancel a running listing. Dead sessions' agentState is
loaded when their chat opens.

A socket that slept or switched networks still reads "connected" until the engine's
60 s ping timeout, so the client probes it with an acked `ping` event when the tab wakes
(`visibilitychange`, `pageshow`, `resume`, `focus`), the network changes (`online`,
`navigator.connection`), or nothing arrived for 20 s — redialing immediately on a fresh
socket (`forceNew`) if already past 55 s quiet, if a probe goes unanswered, or if a
handshake stalls past its deadline (2.5 s, then 5 s, every fourth 10 s for very slow links; a dial
iOS opened before its network/VPN woke never recovers, so it is replaced, not waited out). `Realtime`
is the only dialer (socket.io's own reconnection is off): failed dials back off with jitter up to 3 s,
10 s while the browser reports offline, 30 s while hidden (phones fail every dial of a hidden page).
A wake resets the backoff and dials at once, or joins a handshake that just started.
HTTP calls carry a 20 s client timeout (message reads ask again after 5 s of silence, once) so
half-open HTTP/2 connections fail fast and retry instead of wedging session sync. It bounds silence on
the whole connection: an answer queued behind another download is not given up and asked for again.

**Tracing** (`src/lib/trace/tracer.ts`): every API request injects a W3C `traceparent`
header so `happy-server` links backend spans to the browser action. Set
`VITE_OTEL_EXPORTER_OTLP_ENDPOINT` (or `VITE_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, or
`localStorage["happy-web.otlpEndpoint"]` and reload) to batch-export OTLP/HTTP JSON spans
for `happy-web` (CSP narrows `connect-src` to that origin only when configured). Recent
spans are always kept in memory and readable via `window.__happyTrace.summary()` without
ever recording tokens, secrets, or decrypted payloads.

**CORS preflights** (`src/lib/api/`): the web app calls the server cross-origin, so a request
costs an extra round trip unless the browser may reuse an earlier preflight. It does so per
URL (2 h in Chromium), only if the server names `Authorization` in
`Access-Control-Allow-Headers` and `fetch` runs with `cache: "default"`; the server's
`Cache-Control: no-store` is what keeps responses out of the HTTP cache. Reads with a changing
cursor go to fixed URLs, `POST /v3/query/messages` (up to 100 pages at once) and
`POST /v3/query/sessions`, and fall back to the GETs on servers without them. Messages that
arrive over the socket without a gap count as read and are not fetched again.

Realtime events are never trusted to be gapless. Every (re)connect and every seq gap
triggers a catch-up from the last seq read (closed chats kept warm: only if the list shows they moved).
A wake with a doubtful socket reads the open chats at once, next to the dial, and again when it
connects. Folders, read state and machines are refreshed after the chat and the list.
A chat opens with its saved copy (`messageCache.ts`), still marked as loading, and reads on from it; that read
overlaps the copy by one row, and if the server's row differs the copy is dropped. Sends are idempotent
via `localId`. Codex `message-stream` previews are replaced by the final message that has
the same `streamId`.

## Differences found between Flutter and the Go server

The server wins wherever they disagree. Found while building this client:

1. **Content-key derivation.** The root HMAC is keyed with `"<usage> Master Seed"` and
   takes the secret as data (Flutter's `derive_key.dart`). Daemons seal data keys to the
   public key the app sends, so that order is the effective one. Pinned by a vector
   produced by running Flutter's Dart code.
2. **Most REST routes aren't grpc-gateway JSON.** Sessions, machines and messages come
   from hand-written compat handlers. `GET /v1/machines` returns a bare array, sessions use
   `lifecycleStateCleartext`, and int64 values are JSON numbers. protobuf-es is used only
   for gateway routes (auth) and RPC payloads; everything else is validated with zod.
3. **`update-machine` carries `machineId`.** Flutter reads `id` and so ignores these
   updates. This client uses `machineId`.
4. **Flutter drops `lifecycleStateCleartext`** from REST-loaded sessions; this client uses it.
5. **Message `content` comes in two shapes:** an object `{t:'encrypted',c}` on the socket,
   and the same object as a JSON *string* from `GET /v3`.
6. **MCP server list.** The server knows `github-actions`, `loki` and `prometheus`; Flutter
   lists two, so deselecting one in Flutter also silently disables `prometheus`.
7. **`kubernetesCheckoutBaseDir` is read by Flutter but never published** by the daemon.
   Clients fall back to `/workspace`.
8. **Two meanings of "default" model.** In message meta, `model: null` means "no change";
   in a spawn request, `"default"` means the account default. Going back to Default inside
   a session needs a respawn.
9. **Codex sessions report no context usage** over the app-server path (token-usage
   notifications aren't forwarded), and Codex's `safe-yolo` permission mode maps to a
   read-only sandbox.
10. **Phantom fields.** Flutter sends `startupBashScript` and reads `runtimeType` /
    `podName` / `phase` from spawn responses; none of these exist in the proto.
11. **Rename.** Flutter calls `POST /v1/sessions/:id/rename`, which the server doesn't
    have. This client writes `name` (and `summary`) through
    `POST /v1/sessions/:id/metadata` with `expectedVersion`, retrying on version mismatch.
12. **No archived filter on `/v2/sessions`.** All sessions (archived included) are
    downloaded and decrypted on a full listing (only with an empty cache; deltas and id checks after).
13. **Codex speed on Claude spawns.** Flutter stamps `HAPPY_CODEX_FAST_MODE` on every
    spawn; on Claude it is meaningless and, as a non-switchable key, forced every
    Kubernetes provider switch into a full Pod replacement. The daemon now strips it
    (`normalizeCodexFastModeEnv`); this client sends it for Codex only.
14. **OpenRouter's built-in default model is refused.** Flutter's `openrouter` profile
    defaults to `anthropic/claude-opus-4.6`, a Claude id, and the daemon rejects any Claude
    model on a third-party `ANTHROPIC_BASE_URL` (`provider_model_mismatch`). This client
    starts that profile on `default`.
15. **`model: "default"` on a gateway restore checks the old model.** The daemon's
    provider/model preflight runs before the restore writes the new model, so a gateway
    profile with no `ANTHROPIC_MODEL` is checked against the session's previous model.
    Switching a session on `opus` to such a profile is refused; this client says so before
    sending.
16. **In-Pod switch skips `${VAR:-default}` expansion.** Pod spawns expand profile
    references against the daemon environment (`buildSpawnEnvMap`), but the in-Pod
    Claude switch forwards the request env as sent (`kube_inpod_switch.go`). Built-in
    profiles store references, so a Kubernetes switch to one appears to hand Claude the
    literal reference. Server-side; clients cannot expand the daemon's variables.
17. **Settings write ack.** `POST /v1/account/settings` answers `{success, version}`;
    Flutter reads `settingsVersion` from it, finds nothing and keeps its old version, so
    its next write conflicts once and rebases. This client reads `version`, and on a
    `version-mismatch` re-applies only its own edit (one profile, one custom model) to
    `currentSettings`, never the whole `profiles` list.
18. **Profile default from a reference.** Flutter's editor derives `defaultModelMode`
    from the raw env value, so a built-in edited there can store
    `${Z_AI_OPUS_MODEL:-glm-5.1}` as its default model. This client stores the fallback
    (`glm-5.1`).
19. **Antigravity images and models.** Since happy-cli-go `17e3bad` agy runs over ACP: it
    takes `image` blocks and publishes `metadata.agyModels` (`{id, name}`). Flutter still
    refuses images for agy and shows no picker; this client offers both.
