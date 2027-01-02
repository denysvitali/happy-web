# CLAUDE.md

`happy-web`: small React client for the Happy server. Keep it fast and small (CI budget:
all JS `index.html` loads, soft guardrail 400 KB gzip; lazy-load heavy, rarely used UI).

## Commands
`mise install`, then `pnpm install`, `pnpm dev`, `pnpm lint`, `pnpm typecheck`,
`pnpm test`, `pnpm test:e2e` (Playwright, mocked server), `pnpm build`, `pnpm size`, `pnpm generate` (buf; run after clone
and after bumping the pinned `ref` in buf.gen.yaml; needs access to happy-cli-go), `pnpm vectors` (regenerates crypto vectors from a sibling
happy-cli-go checkout).

## Wire-format sources of truth
The server wins; record its surprises in README.md ("Server quirks").
- Protos: happy-cli-go `proto/server/v1`, `proto/rpc/v1` → `src/gen` (generated, gitignored, CI generates it with secret `HAPPY_CLI_GO_TOKEN`).
- HTTP: grpc-gateway (`internal/server/server.go`) for auth; most session/machine/message
  routes are compat handlers (`internal/server/compat_handlers_*.go`) with non-proto JSON → zod.
- Realtime: `internal/server/ws/`, `internal/wsapi`.
- Crypto: `internal/api/cryptoutil`; key derivation is pinned by this repo's vectors (`src/lib/crypto/__fixtures__`).
- Semantics: happy-cli-go `CLAUDE.md` Key Invariants, `docs/operations/reference.md`.

## Rules
- `.githooks/pre-commit` runs lint, typecheck and tests; keep it green, do not bypass it.
- Decrypted content is typed `Decrypted<T>`; never `dangerouslySetInnerHTML` (lint-enforced).
- Never log tokens, secrets, or payloads. Secret lives in IndexedDB only.
- No CDNs, analytics or inline scripts; CSP in `index.html` + `src/lib/csp.ts`.
- UI is Mantine (CSS modules for custom styling). CSP is `style-src 'self'`, so nothing may
  inject `<style>` at runtime: MantineProvider runs with `withCssVariables`/`withGlobalClasses`
  off, Modal/Drawer use `lockScroll={false}`, and avoid `AppShell`, responsive style props and
  `SimpleGrid`/`Grid` breakpoints. The e2e smoke test fails on any CSP violation.
- Design system: `src/ui/` holds app-agnostic building blocks (NavBar, List, SearchField,
  SectionHeader, EmptyState, StatCard, FormSection, Sheet, Callout, Disclosure, StatusPill,
  IconButton, CopyButton, SwipeAction, OnDemandMenu (for menus that repeat per row), `showUndo`, …); `src/ui/mantine/*` are the global Mantine skins wired in
  `src/theme.ts`. Colours, radii, type, motion come only from `--happy-*` tokens in
  `src/ui/tokens.css` (Mantine's variables are re-pointed there); never hard-code them.
  Tokens sit on `body`, not `:root`: postcss-preset-mantine rewrites `light-dark()` into
  scheme selectors that cannot match `:root`. Mantine CSS is imported as `styles.layer.css`
  so our CSS modules always win. Every component appears in `/components-demo`
  (`src/routes/demo.tsx`).
- Wide screens: the sidebar resizes from its edge and folds to an icon rail (toggle or
  Cmd/Ctrl+B); per-browser in localStorage (`shell/sidebarLayout.ts`), ignored on phones.
- Phones (<48em) use push navigation, not a drawer: `/` is the session list, a chat opens
  full-screen with a back button (the last 3 closed chats stay loaded, socket-fed, so going
  back and in does not reload them). A sub-agent card opens its own read-only page
  (`/s/$sessionId/agent/$toolId`, built from the parent chat's store).
- Startup: `index.html` holds a static shell that `src/boot/` styles before the first paint (a
  classic script plus the stylesheet with the tokens; `vite.config.ts` places both and moves the
  app's CSS below the shell). `login` (`src/app/login.ts`) lives outside React: `main.tsx` signs in,
  dials the socket and starts reading the cached list, then renders once the list is there or 100 ms have
  passed (thousands of sessions take seconds; the bar must not wait). The list's placeholder reuses the
  shell's `.boot-row`, so nothing moves; `.boot-bar`/`.boot-tools` follow the list's bar and places. `happy.listed` in localStorage picks the outline. Initial code
  builds into `react`, `vendor` and `app`; anything the first list view doesn't show is a dynamic
  import (the desktop overview too).
- HTTP and Socket.IO share one `SessionToken` per account. Renew via POST /v1/auth/refresh
  within seven days of expiry or on rejection. A denied renewal returns to linking.
- TanStack Query runs with `networkMode: "always"` (`App.tsx`): `navigator.onLine` lies on
  VPN-only routes, and the default mode parks queries forever after a stray `offline` event.
- Pinned deps (`save-exact`), Renovate keeps them fresh.
- Visual inspection is required after any UI change: `pnpm screenshots` (phone + desktop,
  light + dark) and look at the PNGs. It self-provisions Chromium, even rootless (no apt
  needed; `scripts/e2e-setup.sh`), so "can't launch the browser" is a bug to fix, not a skip; a Stop hook (`.claude/hooks/visual-check.sh`) blocks
  finishing while UI sources are newer than the last screenshots. Chat changes are judged on
  the mocked ops session (`opsRecords` in `src/components/chat/fixtures.ts`, shots `screenshots/*-ops*.png`).
- Transcript: plain tool calls and thinking fold into one-line `steps` runs (`groupSteps`);
  sub-agents, unanswered questions and pending permissions stay out as cards. Finished turns
  fold their working into one `work` line above the final reply (`groupTurns`); the live
  turn and anything waiting for the user never fold.
  The Working row under a live turn says what is happening now (`liveActivity` in
  `tools/steps.ts`): "Waiting for you" if anything waits on the user, else the running call
  (a sub-agent's own, if deeper) and its time, else "Writing reply" or "Thinking" (+ "quiet Ns" after 30s with no new step),
  then the turn's step/agent counts and elapsed time; one line, never moves the transcript.
  Background shell jobs (Bash `run_in_background`: receipt → `async`, ended by `local_bash`
  task rows / `<task-notification>`) spin with a "background" chip and keep that row up after
  the turn ("In background · …", `backgroundJobs`) while the session is online.
  Outside the chat the daemon's own count tells: `background` in `alive-batch` makes the status `background`
  ("In background"), which lists, fleets and Home treat as running (`isBusy`), never as done.
  MCP shells (`ssh_execute`, `run_command`, …) render as Bash with a `user@host:cwd$` prompt
  (`shellTarget`); their JSON envelopes unpack via `shellOutput`.
  ACP calls (agy/OpenCode: title as name + `kind`, agy's PascalCase args) map onto
  Bash/Read/Edit/Write/Grep in `lib/sync/acpTools.ts`; agy edits carry ACP diff blocks in the result.
  Perplexity Computer sends ACP step titles as descriptions. After merging by id, show
  unnamed title-only steps as thoughts. A read title is a label, never a path to fetch.
  agy image Reads return no pixels, so the card fetches the file from the running session
  (`tools/sessionImage.tsx`, `fetchAnyFile` over `bash`: agy reads outside the cwd, e.g. its brain dir).
  Codex has no Read tool: shell calls that only print files are titled Read but keep the terminal body
  (`shellReadPaths`: Codex's own labels in `parsed_cmd`, else a guess from the script). Its `view_image` rows
  carry the picture; older daemons send only the path, fetched like agy's.
  The header's bot button (`chat/agents.tsx`, count badge) lists running sub-agents
  (`runningAgents`) and links each to its page; it reads only the loaded chat, never pages
  history in: Claude `task_*` ticks (their `description` as title) open an anchor for an
  agent spawned before the loaded window.
  A Claude Workflow is one task: its agents exist only as `workflow_progress` rows on its ticks,
  which buildView turns into synthetic Agent children (`<callId>#<index>`, queued/running/done,
  last tool as activity; no transcript), so they get cards, pages and the running list.
  A call with no result is closed as interrupted once a later `ready` ends its turn or the
  session is halted (`isHalted`); questions, pending permissions and background agents wait.
  A pending AskUserQuestion is answered in the card (no Allow/Deny bar): picks go back on the
  `permission` RPC as `updatedInput.answers` (question → comma-joined labels); Skip denies.
  Models: Claude's `message.model` (what actually answered, so fallbacks show; never its
  `meta.model`, which is the selected alias), else payload/meta `model`. A change per thread
  is a `model` block that never folds; agent replies show their model on hover.
  The picker chip shows the selection, but Default (and ids the catalog lacks, e.g. old
  daemons' guessed `claude-sonnet-5-5`) show the model that answered (`chipLabel`).
  Effort is its own slider chip (`EffortPicker`, steps from the catalog; typed-in ids get
  all five): Claude/Codex fold it into the selection (`opus:high`), Prime sends
  `reasoning_effort`. Default never takes one: happy-cli-go rewrites `default:<effort>` to a
  fixed model.
  A growing reply re-parses only the open part of its tail (`chat/markdown-growing.tsx`): the
  output must equal a whole parse (its test compares them). Sub-agent pages mount every row,
  in steps, so the browser's own find works there.
- `ChatViewer` (`lib/sync/chat.ts`) folds new rows into an open chat incrementally: never mutate a rendered
  block, or its row goes stale; derived facts are cached per block (`perBlock`).
- Find in session (Cmd/Ctrl+F or the header button; the list is virtualized, so browser find
  misses most of it): client-side over loaded history (E2E), "Earlier" pages older in. Hits
  open their folds (`useFold` in `chat/reveal.ts`); matches are painted with the CSS Custom
  Highlight API (`::highlight` rules in `app.css`), never by rewriting the DOM.
- New session "System prompt" (Advanced, Claude only): spawn env `HAPPY_APPEND_SYSTEM_PROMPT`, which the
  daemon passes as `--append-system-prompt`. Not re-sent on provider switch restores.
- Composer task chip (`plan.tsx`): Happy session ToDos (encrypted `metadata.todos`,
  `src/lib/sync/todos.ts`) count when present, else the unfinished TodoWrite plan.
- Live list state is `SessionViews` (`lib/sync/sessionViews.ts`), read through `useSessionViews(select)`: arrange
  rows from `layout`, take text from `useLiveView` (`views` re-renders on every event). The Sidebar mounts its queries.
- `theme.ts` runs at startup: skin components the shell doesn't render with `skin<XFactory>()`, never by importing them.
- Session list: grouped by project by default (approvals pinned on top, archive collapsed;
  "Group by" in the "⋯" menu). Order is sticky (`ListOrder`): rows rank by when their
  current burst of activity began, so busy sessions don't leapfrog; one moves up only after
  10 quiet minutes. Nothing moves under a hovering mouse or a finger (`useOrderHold`);
  held moves land on release and slide. Row subline: approvals/Inbox/ToDos, else the newest
  main-thread text (`latestText`: socket + a running session's tail; plaintext, memory only)
  when newer than `metadata.lastTurn`, else lastTurn. A number pill on a row means unread or approvals, nothing
  else (git counts read as new messages there; they live on Home and in the recap). Touch: swipe a row left to archive it (stops a live session
  first; no confirm, Undo in the toast). Archived sessions sit in one section, in their folders, or hidden
  ("⋯" menu, per browser); search always finds them. Avatars are identicons (`SessionAvatar`): tint from the
  project, glyph from the session id; changing `hashString` or reordering `SESSION_GLYPHS`
  re-skins every session.
- The list's frame (`sessions/Places.tsx`): Home, Sessions and Search are one row under the sidebar's title and,
  with Inbox and New, the phone's bottom bar (same DOM, `order`). While the list shows, "Sessions" is a menu: "Needs you"/"Unread"
  (queues, not tabs; the title names an active one), then a jump to any folder or project. Unread also has its own button
  (`UnreadButton`: the sidebar's row, the phone's title bar). Rare actions live in "⋯"
  (`listOptions`). On phones the title bar scrolls with the list (`scrollMargin`), except while it holds the search
  field or a queue's "Show all"; the selection bar takes the bottom bar's place, and only `.places` pads the bottom safe area.
  The section being read keeps its own header row pinned (`pins`: `sticky` with a negative `top`, transform unchanged).
  Folder and header rows carry `members`, all they would hide; badges sum those live (`rollUp`: approvals, running, unread).
  The selection is only ever what the list shows: whatever hides a row drops it.
  Three or more projects without news for 3 days (by calendar day, so nothing moves under the reader) fold into
  "Quiet for days" (`QUIET_KEY`), unless nothing else would be left.
- Fleets (`lib/sync/fleet.ts`, `sessions/FleetStrip.tsx`): a session's children fold into a strip under it (a mark
  each, then as many counts as fit), closed by default; those needing the user (3 at most) and the open chat stay
  listed. Archived ones are only counted unless listed "in their folders". `folderRows` builds them, with or without folders.
  "Failed" comes from pod/lifecycle state, never from message text. A closed fleet is one unit: archiving
  its parent from the list (swipe, row menu, bulk) takes the unarchived children too (confirmed if any runs or waits); Delete takes only the parent.
- New session: right-click a project header (local dirs) → "New session in this directory…"
  opens the modal preselected to that directory. MCP options live under Advanced (Kubernetes
  mode); Bypass is the default permission mode for every agent (other modes are switchable).
- New session "Introspection" (Advanced, Kubernetes; only where the machine's metadata says `introspection`): the
  agent may read the user's other sessions (happy-cli-go `docs/operations/introspection.md`). Off and not remembered;
  restores leave the field out, which keeps the daemon's grant.
- Session folders: one E2E-encrypted KV doc shared with agents
  (happy-cli-go `docs/operations/session-folders.md`). `src/lib/sync/folders.ts`
  holds the pure model, `folderSync.ts` the optimistic, version-checked sync,
  `folderList.ts` the foldered list (search stays flat). Never write a doc you
  can't read, nor the ciphertext cached in IndexedDB: it only fills the list until the server answers. Multi-select: Cmd/Ctrl/Shift-click, the row menu's "Select", or a touch long
  press (selects the row; dragging on carries the whole selection, `touchDrag.ts`). The bar
  offers Move to…, Archive (Undo toast) and Select all/Stop/Unarchive/Delete (confirmed);
  mice/pens drag onto folder rows with HTML5 drag-and-drop. `pnpm vectors` also regenerates the Go folder envelopes.
- Inbox (`/inbox`, lazy): agents' `inbox_send` messages from each session's encrypted
  `metadata.inbox` (`src/lib/sync/inbox.ts`). Read/done/replied
  is the user's triage (Done = acknowledge; filing offers Undo); a reply is a user message `Re: <subject>\n\n<text>`.
  The badge (`inboxBadge`) numbers only what `needsReply` (as "Needs you" has it, so never archived sessions); other unread mail is a dot.
- Files (`/s/$sessionId/files?path=`, lazy; session menu "Browse files"): the session's
  own RPCs (in the Pod for k8s), any agent, running sessions only. Start at the cwd with
  relative links and `listDirectory`/`readFile`. Outside it, absolute links browse read-only
  via `bash` (GNU find for listings and the same download chunks even for small files).
  Images (≤64 MB) open in the chat lightbox (`components/files/ImageViewer.tsx`, pages through the
  folder's images, fetched on view); other files download. Always send absolute paths.
  Reads take the size from the file (`statFile`), never from the listing, and fail if it changes meanwhile. `readFile` caps at 1 MiB, so bigger downloads stream as 768 KiB
  `dd | base64` chunks over `bash` (path via stdin, never in the command), up to 8 GiB,
  or `readFileRange` where the session's `rpc-capabilities` lists it; 2 to 8 run at once;
  from 128 MiB they stream through `public/download-sw.js` (scoped to `dl/`, no caching; `streamDownload.ts`)
  into the browser's download manager (no quota, one copy); Safari or no start in 15 s: an OPFS temp file
  (quota-bound, swept after 15 min), else RAM (512 MiB cap).
  Transfers belong to `components/files/downloads.ts` and `uploads.ts`, not the page: they survive navigation,
  retry transient RPC drops (`retryTransient`), and hold a screen wake lock (`wakeLock.ts`) while big ones run.
  Closing the tab ends uploads (it asks first), and so does forgetting the device.
  Uploads (button or drop, into the open folder, ≤512 MiB): `writeFile` up to `UPLOAD_CHUNK` (~2.95 MiB: the daemon
  refuses requests that decrypt to over 4 MiB), else parallel `dd seek` chunks into a hidden temp file, size-checked and `mv`'d into place; existing
  names need a Replace confirm, directories are never replaced.
  "New directory" (`mkdir`) and the row menu's Delete (`rm -rf`, confirmed) also go over
  `bash` with the path on stdin; `removePath` refuses `/` and relative paths.
- Providers (Settings → Providers, or the provider chip's "Manage providers…"; lazy,
  `account/ProvidersSheet.tsx` + `ProfileEditor.tsx`): edits the profiles in the
  account settings blob. `Account.updateAccountSettings(edit)` is the only writer: a pure
  edit from `lib/sync/profileEdit.ts`, version-checked, re-run on `version-mismatch`;
  unknown keys and profile fields pass through, and every profile is written with all its fields.
  The model picker's "Custom model…" (Claude/Codex) remembers ids in `customModelModes`.
- Providers for agents (Machine sheet, `account/SharedProviders.tsx`, `lib/sync/sharedProviders.ts`): opt-in per
  machine and profile, so its agents can `session_spawn` children on it. The daemon can't read the settings blob, so
  it gets a copy (env per agent and listed model, from `providerSpawn`); saving or deleting a profile must refresh
  the copies (`refreshShared`). Daemon side: happy-cli-go `docs/operations/nested-sessions.md`.
- Plan usage (`session/UsageMeter.tsx`, `lib/sync/usage.ts`): resets the user can spend (Claude
  `cedar_ember` grants, read by the daemon through Claude Code; Codex reset credits) show with a countdown,
  also on the chip in their last 48 h. Display only: never add a way to spend one.
- Settings → Machines lists the online ones; the rest fold into "N offline" (newest first; those unseen for 30 days can be forgotten at once). Names go through
  `machineName` (drops the daemon's "(go)"), versions through `daemonVersion`.
- Machine sheet (Settings → Machines, or a session's menu "Machine…"; `account/MachineSheet.tsx`,
  lazy via `account/open.ts`): the Happy daemon
  (`get-daemon-version`/`update-daemon`) and agent CLIs (`get-provider-versions`/`update-provider`),
  parsed in `src/lib/sync/machineUpdates.ts`. Updates are daemon-side jobs: start, then poll the
  cached status; any successful update restarts the daemon, so each one is confirmed first.
  Old daemons answer `method_unsupported`.
  "Sign-ins" (`AgentSignIns.tsx`, `lib/sync/agentAuth.ts`, `<agent>-auth-*` RPCs): the daemon
  runs each CLI's own login and the app only opens its link (per-agent host allowlist). Claude
  and Antigravity relay a pasted code; Codex shows a ChatGPT device code and Perplexity a code to compare; both poll the flow.
  On Kubernetes one login serves every session of that agent. Rows the daemon can't serve
  (`unsupported`/`method_unsupported`) are hidden.
  "Session workspaces" (`WorkspacesSheet.tsx`, `lib/sync/workspaces.ts`, Kubernetes machines): the volumes stopped
  sessions still hold, by node (fullest disk first, then largest), with the daemon's own deletion time, and deleting them sooner (always confirmed, naming
  sessions whose last turn left unpushed work or never said). It deletes files and agent memory, never the chat.
- Linking devices (`account/LinkDevice.tsx`, `lib/auth/approve.ts`): Settings → Machines
  → "Link a device…" or `/terminal/connect` (what `happy auth login --method web` opens;
  `main.tsx` moves `#key=` into the hash route, the build copies index.html there).
  Terminals get the data-key answer, never the master secret; a link alone never approves.
  Recovery key (`account/RecoverySheet.tsx`, `lib/auth/recovery.ts`): the only way in without a linked device.
  Signing in with it must send `mustExist`: the server otherwise creates an account for a mistyped key.
  Machine sheet "Forget" = `DELETE /v1/machines/:id` (unlist only; a live daemon re-registers).
  "Rename" writes `displayName` + `displayNameByUser: true` over the socket
  (`machine-update-metadata`, CAS); daemons since happy-cli-go `ee42d9e` keep it, older ones
  overwrite it on reconnect. "Reset" drops both and the daemon republishes its name.
- Deploys: the build writes `version.json`; open tabs poll it and offer a reload
  (`src/app/version.ts`). connect-src therefore includes `'self'`.
- Session list fetch (`listCache.ts`): lite `/v2/sessions` (`omit=lastMessage,agentState`) +
  `/v2/sessions/active` overlay, cached as ciphertext rows in IndexedDB, refreshed by
  `changedSince` deltas plus an id check (`omit=metadata`) for deletions/new messages; full
  listing only with an empty cache (daily on servers without `omit=metadata`).
  A long cached list opens in two steps (`hydrate`): first what is not archived, plus relatives
  (`earlyRows`), then the rest. The `sessionsKey` query is the whole list or nothing; the first part
  lives in `Account.partial`, seen only by the sidebar's rows (`rowsOf`) and `useSession`. Never feed
  it to anything that counts, prunes, saves or deletes: read-state would drop every session it lacks.
  Refresh via `refreshList()` (coalesced, never cancels a listing); prefer socket patches.
  The cache keeps each row's data key resealed under the master secret (`Cipher.resealed`), so
  reopening skips X25519. Socket and background edits go through `patchLive` (one list write per
  200 ms), the user's own through `patchSession`; inside `Account` read the list with `patches.list()`.
  Listings name the ciphertext versions held (`knownVersions`) and get those fields back empty (`fillKnown`);
  `update-session` keeps the rows as new as the socket (`patchRow`).
- Saved chats (`messageCache.ts`): ciphertext of a chat's newest rows, saved when it has loaded, on leaving it
  and on hiding the tab (never per message). `ChatStore.restore` shows it; the first read must confirm it
  (`unchecked`) before anything is saved again. It holds one gapless range of seqs.
- Unread badges: `src/lib/sync/unread.ts` keeps each session's seen seq and counts
  main-thread agent replies only. Seen marks and Inbox triage are cached in localStorage and
  synced across browsers by `readSync.ts` (KV `read-state`, merge-only; format in README;
  seen marks batch for 30s, triage 2s, hiding flushes). New marks go to the small `read-state-recent`
  and are folded into the ~100 KB `read-state` now and then; a mark must never be in neither (README).
  A fresh browser counts only after that doc loads, or its "all seen" baseline would clear
  every other browser's badges.
- Session menu "After restart…" (`lib/sync/startupResume.ts`): the per-session opt-in to be
  respawned with a message after a daemon restart/reboot. The owning daemon writes it
  (machine RPC `session-startup-resume-set`), never the client; the daemon's legacy todo marker reads as off.
  "After limit reset…" (`limitResume.ts`, `session-limit-resume-set`) is its sibling: continue once the usage limit
  resets, also for the sessions it started (`rootSessionId`). "Limit resets at …" (`lastTurn.limitResetsAt`) shows in
  the chat and the list until then, or until the session moves on.
- Claude sign-in card (`lib/sync/signIn.ts`, `chat/signin.tsx`): a Kubernetes Claude session
  whose login is missing/rejected posts a row with `claudeLogin` (happy-cli-go `claude_auth_gate.go`);
  it renders as a card (claude.ai/claude.com/anthropic.com links only) whose code goes to the
  session RPC `claude-login-submit` `{code}`. It waits for the user until the agent speaks again.
- Private input card (`lib/sync/secretInput.ts`, `chat/secret.tsx`): the agent's `run_with_secret`
  request in `agentState.requests` (happy-cli-go `secret_input.go`). It shows the exact command;
  values stay in component state and go only to the session RPC `secret-input-respond`, never into
  a message, draft or storage. If no tool call is waiting, the client messages the agent to collect
  the result. The `permission` RPC cannot answer it, so never give it an Allow/Deny bar.
- When a visual helps, use Markdown images with an absolute session path
  (`![Updated charging dashboard](sandbox:/tmp/charging.png)`) or a fenced
  `mermaid` block. The browser reads images from the running session and
  renders diagrams locally via `pele/lazy` as SVG images. File previews (images, links, Read
  cards) check the file's checksum on every mount (`checkFile`) and re-read only a changed one;
  a link's Download goes through `components/files/downloads.ts`, whatever the size.
- Compact wire (happy-cli-go `docs/operations/compact-wire.md`): every reader takes compressed plaintext
  (`crypto/compress.ts`), image blobs and preview deltas (`n`). User messages use them only while the session's
  metadata says `wire >= 1` and `wireBy` equals `version` (`Account.readsCompact`). The account's own documents (KV, list cache) stay plain:
  `decryptLegacyJson` is synchronous and rejects compressed input.
  Blob images travel as `happy-blob:` URIs (`sync/blobRef.ts`) wherever a `data:` URL could; only `ImageStrip`
  resolves them, near the screen, in a box of the final size (`sync/blobs.ts`; ciphertext cached in the
  `happy-web-blobs` database, ≤100 MB, deleted by "Forget this device"). A failed upload goes inline.
  Live packets apply in arrival order (`ChatStore.inOrder`): a delta must follow its snapshot.
- Perplexity (`perplexity` flavor; a computer needs its CLI and `perplexity login`, Kubernetes the Machine sheet's sign-in):
  happy-cli-go runs one `computer exec --json` per message, billed in the account's Computer credits. No MCP servers. Only Bypass is offered. The daemon lists models via `get-perplexity-models`. Switching forks the Perplexity thread with its history on the next message.
- Image attachments: user content becomes a block array with base64
  `image` blocks (≤1568px, ≤3.4 MB base64); Har is text-only. OpenCode tells the model itself when it cannot read images.
  HEIC goes out as JPEG: where the browser can't decode it (all but Safari), `chat/heic.ts` runs libheif in a worker per
  picture (0.5 MB gzip, lazy). Keep WebAssembly in that worker: workers don't inherit the page's meta CSP, which forbids it.
  A message over the server's 2 MiB cap has its images written to `/tmp` in the session instead
  and only names the paths (`lib/sync/imageFiles.ts`); that needs a running session.
