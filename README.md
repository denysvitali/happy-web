# happy-web

A fast, lightweight web client for the [Happy](https://github.com/denysvitali/happy-cli-go)
server: link this browser to your account, then follow, steer and start agent sessions
(Claude Code, Codex, OpenCode, …).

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
HEIC photos are converted to JPEG in the browser.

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
open images in the viewer, preview plain text and HTML up to 1 MiB, and offer
any file up to 8 GiB as a download. Self-contained `.html` and `.htm` documents
render in a sandbox with inline styles and scripts. External resources are blocked.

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

Then, in a browser that is already linked, open **Settings → Link a device…** and paste the link
shown (or scan its QR code with the Happy app). With no linked device at hand, sign in with the
account's recovery key.

## Security model

- **End-to-end encryption.** The server only stores ciphertext. Linking uses the
  account-auth request/approve flow: the browser shows `happy:///account?<ephemeral X25519
  public key>`, the approving device answers with `box(masterSecret)`, and the server returns a token.
  Session and machine payloads use AES-256-GCM data keys (sealed to the account content
  key) or legacy NaCl secretbox. Both paths are tested against vectors produced by the Go
  code, and the key tree against a fixed one.
- **Linking other devices** (Settings → Machines → Link a device…, or the
  `<webapp>/terminal/connect#key=…` page `happy auth login --method web` opens; set the
  CLI's `HAPPY_WEBAPP_URL` to this app). A terminal (`happy://terminal?<key>`) gets the
  data-key answer `box(0x00 ‖ contentPublicKey)`, never the master secret; another browser
  or app (`happy:///account?<key>`) gets `box(masterSecret)`. Approving always takes a tap.
  "Forget" only unlists a machine (`DELETE /v1/machines/:id`); the server cannot revoke its
  token, and a running daemon registers it again.
- **Recovery key** (Settings → Recovery key). The master secret as base32 in groups of five, the
  format Happy clients have always used. The account is an Ed25519 key seeded with that secret,
  so the key alone signs in (`POST /v1/auth` with `mustExist`, or a typo would open a new, empty
  account). The sheet signs in once to prove the key before the user relies on it. It cannot be
  changed or revoked.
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
document they can't read or whose `v` is newer.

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
A stalled hidden dial goes straight to the longest backoff. A wake resets the backoff
and dials at once, or joins a visible handshake that just started.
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

Use the browser span duration for elapsed time when device and server clocks differ.
HTTP spans measure time to headers and body separately for each attempt. WebSocket
RPCs carry their own `traceparent` so `ws.rpc` shows the server route and Redis retries.
For `websocket.reconnect`, `happy.ws.visible_wait_ms` excludes time in hidden tabs.
`files.download` counts native reads, shell fallback calls, retries and completed bytes.

**CORS preflights** (`src/lib/api/`): the web app calls the server cross-origin, so a request
costs an extra round trip unless the browser may reuse an earlier preflight. It does so per
URL (2 h in Chromium), only if the server names `Authorization` in
`Access-Control-Allow-Headers` and `fetch` runs with `cache: "default"`; the server's
`Cache-Control: no-store` is what keeps responses out of the HTTP cache. Reads with a changing
cursor go to fixed URLs, `POST /v3/query/messages` (up to 100 pages at once) and
`POST /v3/query/sessions`, and fall back to the GETs on servers without them. Messages that
arrive over the socket without a gap count as read and are not fetched again.

Open chats repair gaps on reconnect and on out-of-order messages. Closed chats kept in
memory still accept live rows and repair gaps when reopened. Read-state requests include
the version already in memory so the server can answer 204 when unchanged.
A cold chat starts with 16 recent rows, or 10 on a constrained connection. Older history
loads automatically up to a soft 64 KiB ciphertext budget on fast connections. Data Saver
or a slow response leaves the rest for “Load earlier messages”.
A wake with a doubtful socket reads the open chats at once, next to the dial, and again when it
connects. Folders, read state and machines are refreshed after the chat and the list.
A chat opens with its saved copy (`messageCache.ts`), still marked as loading, and reads on from it; that read
overlaps the copy by one row, and if the server's row differs the copy is dropped. Sends are idempotent
via `localId`. Codex `message-stream` previews are replaced by the final message that has
the same `streamId`.

## Server quirks

Where the Go server and daemon behave differently from what their protos suggest:

1. **Content-key derivation.** The root HMAC is keyed with `"<usage> Master Seed"` and
   takes the secret as data. Daemons seal data keys to the public key a client sends, so
   that order is the effective one. Pinned by `key-tree-vectors.json`.
2. **Most REST routes aren't grpc-gateway JSON.** Sessions, machines and messages come
   from hand-written compat handlers. `GET /v1/machines` returns a bare array, sessions use
   `lifecycleStateCleartext`, and int64 values are JSON numbers. protobuf-es is used only
   for gateway routes (auth) and RPC payloads; everything else is validated with zod.
3. **`update-machine` carries `machineId`**, not `id`.
4. **Message `content` comes in two shapes:** an object `{t:'encrypted',c}` on the socket,
   and the same object as a JSON *string* from `GET /v3`.
5. **`kubernetesCheckoutBaseDir` is never published** by the daemon. Clients fall back to
   `/workspace`.
6. **Two meanings of "default" model.** In message meta, `model: null` means "no change";
   in a spawn request, `"default"` means the account default. Going back to Default inside
   a session needs a respawn.
7. **Codex sessions report no context usage** over the app-server path (token-usage
   notifications aren't forwarded), and Codex's `safe-yolo` permission mode maps to a
   read-only sandbox.
8. **No rename route.** This client writes `name` (and `summary`) through
   `POST /v1/sessions/:id/metadata` with `expectedVersion`, retrying on version mismatch.
9. **No archived filter on `/v2/sessions`.** All sessions (archived included) are
   downloaded and decrypted on a full listing (only with an empty cache; deltas and id checks after).
10. **`HAPPY_CODEX_FAST_MODE` is for Codex spawns only.** Elsewhere it is meaningless; the
    daemon strips it (`normalizeCodexFastModeEnv`).
11. **Claude models are refused on a gateway.** The daemon rejects any Claude model on a
    third-party `ANTHROPIC_BASE_URL` (`provider_model_mismatch`), so the built-in
    `openrouter` profile starts on `default`.
12. **`model: "default"` on a gateway restore checks the old model.** The daemon's
    provider/model preflight runs before the restore writes the new model, so a gateway
    profile with no `ANTHROPIC_MODEL` is checked against the session's previous model.
    Switching a session on `opus` to such a profile is refused; this client says so before
    sending.
13. **In-Pod switch skips `${VAR:-default}` expansion.** Pod spawns expand profile
    references against the daemon environment (`buildSpawnEnvMap`), but the in-Pod
    Claude switch forwards the request env as sent (`kube_inpod_switch.go`). Built-in
    profiles store references, so a Kubernetes switch to one appears to hand Claude the
    literal reference. Server-side; clients cannot expand the daemon's variables.
14. **Settings write ack.** `POST /v1/account/settings` answers `{success, version}`. On a
    `version-mismatch` this client re-applies only its own edit (one profile, one custom
    model) to `currentSettings`, never the whole `profiles` list.
