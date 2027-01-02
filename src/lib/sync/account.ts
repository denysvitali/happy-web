// The linked account: HTTP client, socket, per-row ciphers, the session and
// machine lists (TanStack Query cache, patched from socket updates) and the
// open chats. Framework-agnostic; React binds to it in src/app/account.tsx.
import type { DescMessage, JsonObject, MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import type { QueryClient } from "@tanstack/react-query";
import { ApiClient } from "../api/client";
import { HttpError } from "../api/http";
import type { Ephemeral, MachineRow, SessionRow, UpdateBody } from "../api/schemas";
import { encodeBase64 } from "../crypto/base64";
import { decryptLegacyJson, encryptLegacyJson } from "../crypto/primitives";
import { SessionToken } from "../auth/sessionToken";
import { sealLinkAnswer, type LinkTarget } from "../auth/approve";
import { formatRecoveryKey, opensAccount } from "../auth/recovery";
import { renameMachineMeta } from "./machineRename";
import { parseSecretResponse, SECRET_RESPOND_METHOD, secretNudge } from "./secretInput";
import { createCipher, type Cipher } from "../crypto/cipher";
import type { AccountKeys } from "../crypto/keys";
import { Realtime, RpcError, type RealtimeStatus } from "../realtime/socket";
import { parseAuthBegin, parseAuthStatus, type AuthAgent } from "./agentAuth";
import type { BlobRef } from "./blobRef";
import { ChatStore, userRecord, type CompactWire } from "./chatStore";
import {
  agentState as agentStateSchema,
  machineMetadata,
  sessionMetadata,
  type AgentState,
  type MachineMetadata,
  type SessionMetadata,
} from "./decode";
import { normalizeRecord, type Normalized } from "./normalize";
import { checkWorkspaceDeleted, parseWorkspaces } from "./workspaces";
import { parseDaemon, parseProviderUpdate, parseVersions } from "./machineUpdates";
import { parseSharedProviders, refreshCopies, type ProviderCopy } from "./sharedProviders";
import { parseSessionOptionReply } from "./startupResume";
import { FolderSync } from "./folderSync";
import { FOLDERS_KV_KEY, forgetSession } from "./folders";
import { fileType, type FileEntry } from "./files";
import { storeImages } from "./imageFiles";
import type { ImageData } from "./imageNotes";
import { decodeAccountSettings, EMPTY_SETTINGS, type AccountSettings, type ProviderSpawn } from "./profiles";
import { buildProviderSwitchRequest, buildSpawnRequest, newSessionId, parseRepoBranchesReply, type RepoBranches, type SpawnOptions } from "./spawn";
import { InboxTriage, localTriageStorage } from "./inbox";
import { changedSinceFor, checkRows, earlyRows, emptyList, fillKnown, knownVersions, likelyListed, FULL_SYNC_MS, ID_CHECK_MS, ListCache, MAX_REFETCH, mergeRows, type ListState } from "./listCache";
import { MessageCache } from "./messageCache";
import { mapSliced } from "../slices";
import { Throttle } from "../throttle";
import { SessionPatches, type PartialList, type SessionPatch } from "./sessionPatches";
import { Store } from "./store";
import { isReadKey, newerEntry, ReadSync, TRIAGE_SYNC_MS } from "./readSync";
import { isReply, localSeenStorage, parseSeen, rowText, Unread } from "./unread";
import { tracer } from "../trace/tracer";

export interface SessionItem {
  id: string;
  active: boolean;
  activeAt: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastSeq?: number | undefined;
  /** Newest message (seq + time). The row's `updatedAt` also moves on
   * metadata/state writes, so it is not "last activity"; see activityAt(). */
  lastMessage?: { seq: number; at: number } | undefined;
  /** Newest main-thread text seen (socket or fetched rows; memory only, never
   * cached: it is plaintext). Beats `meta.lastTurn` when newer, so a busy
   * session previews what it is saying now, not how its last turn ended. */
  latestText?: LatestText | undefined;
  lifecycle: string;
  meta: SessionMetadata;
  metadataVersion: number;
  agentState: AgentState;
  agentStateVersion: number;
  /** False when the lite list left agentState out (dead sessions); the chat
   * loads it on open, since its completed permissions annotate the transcript. */
  agentStateLoaded?: boolean;
  undecryptable: boolean;
}

export interface LatestText {
  seq: number;
  at: number;
  text: string;
  /** The user's own message. */
  mine: boolean;
}

const newerText = (cur: LatestText | undefined, seq: number, at: number, n: Normalized | null): LatestText | undefined => {
  if (cur && cur.seq >= seq) return cur;
  const t = n && rowText(n);
  return t ? { seq, at, ...t } : cur;
};

/** `x` with `m` as its newest message, unless it already knows a newer one. */
const stamped = (x: SessionItem, m: { seq: number; createdAt: number }): SessionItem =>
  x.lastMessage && x.lastMessage.seq >= m.seq ? x : { ...x, lastMessage: { seq: m.seq, at: m.createdAt } };

/** A freshly listed row over what the list shows: the socket may be ahead of
 * the listing (new messages do not move updatedAt). */
function mergeListed(it: SessionItem, cur: SessionItem): SessionItem {
  const next = { ...it, latestText: cur.latestText };
  if ((cur.lastSeq ?? 0) > (it.lastSeq ?? 0)) next.lastSeq = cur.lastSeq;
  if (cur.lastMessage && cur.lastMessage.seq > (it.lastMessage?.seq ?? 0)) next.lastMessage = cur.lastMessage;
  if (cur.metadataVersion > it.metadataVersion) Object.assign(next, { meta: cur.meta, metadataVersion: cur.metadataVersion, lifecycle: cur.lifecycle });
  if (it.agentStateLoaded && cur.agentStateVersion > it.agentStateVersion) Object.assign(next, { agentState: cur.agentState, agentStateVersion: cur.agentStateVersion });
  return next;
}

/** When the session last did something visible: its newest message, falling
 * back to the row's updatedAt until that is known. */
export const activityAt = (s: SessionItem): number => s.lastMessage?.at ?? s.updatedAt;

export interface MachineItem {
  id: string;
  active: boolean;
  activeAt: number;
  meta: MachineMetadata;
  metadataVersion: number;
}

export interface Presence {
  thinking: boolean;
  /** Tasks that outlive the turn (shell jobs, sub-agents) still running; 0 from daemons that don't report them. */
  background: number;
  activeAt: number;
}

type Protos = typeof import("./rpcProtos");
let protos: Promise<Protos> | undefined;
/** A failed chunk load is not cached: the next RPC retries the import. */
const loadProtos = () =>
  (protos ??= import("./rpcProtos").catch((e: unknown) => {
    protos = undefined;
    throw e;
  }));

/** A versioned ciphertext of an `update-session`. */
type SealedField = { value?: string | null | undefined; version: number } | null | undefined;

export const sessionsKey = ["sessions"] as const;
export const machinesKey = ["machines"] as const;
export const accountSettingsKey = ["account-settings"] as const;

export interface Spawning {
  startedAt: number;
  kubernetes: boolean;
}

/** How long a just-spawned session may take to appear (Pod scheduling,
 * image pull, clone). */
const SPAWN_WAIT_MS = 5 * 60_000;
/** The server's live list reaches back 15 minutes; clocks differ a little. */
const ACTIVE_MS = 20 * 60_000;
/** A socket silent for this long may have missed something: a wake reads ahead of it. */
const DOUBTFUL_MS = 20_000;
/** What a reconnect refreshes last waits at most this long for the chat and the list. */
const RECONNECT_REST_MS = 5_000;
/** Closed chats kept loaded (and socket-fed) for a quick return. */
const WARM_CHATS = 3;
/** Bounds IndexedDB cache hydration so a wedged mobile wake DB open never blocks fetchSessions. */
const HYDRATE_TIMEOUT_MS = 2_500;
/** The same once IndexedDB has proved to work: reading thousands of rows takes a slow phone a while. */
const HYDRATE_REST_MS = 15_000;
/** Only probe on window focus if the socket has been quiet longer than this. */
const FOCUS_QUIET_MS = 5_000;
/** Socket events reach the session list and presence at most this often: each
 * change re-derives the whole sidebar, and a fleet sends dozens a second. */
const LIVE_MS = 200;
/** Seen marks are one ~90 KB localStorage value; an open chat moves them on every reply. */
const SEEN_SAVE_MS = 1_000;
/** Rows read from a running session's tail to find its latest text. */
const TAIL_ROWS = 10;

interface NetworkInfoLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
}

const networkConnection = (): NetworkInfoLike | undefined => (globalThis.navigator as (Navigator & { connection?: NetworkInfoLike }) | undefined)?.connection;

/** `p`, or null if it fails or takes longer than `ms`. */
function atMost<T>(ms: number, p: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  return Promise.race([p.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** Lets what was just set reach the screen before more work; a hidden tab paints nothing. */
const painted = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 100);
    globalThis.requestAnimationFrame?.(() => setTimeout(resolve, 0));
  });

const byActivity = (items: SessionItem[]) => items.sort((a, b) => activityAt(b) - activityAt(a));

export class Account {
  readonly api: ApiClient;
  readonly realtime: Realtime;
  readonly status = new Store<RealtimeStatus>("connecting");
  readonly presence = new Store<ReadonlyMap<string, Presence>>(new Map());
  /** Sessions this tab spawned that the server does not list yet (a
   * Kubernetes Pod registers its session only once it runs). */
  readonly spawning = new Store<ReadonlyMap<string, Spawning>>(new Map());
  readonly unread: Unread;
  private readonly seenKey: string;
  /** The user's Inbox triage (read/done/replied). */
  readonly inbox: InboxTriage;
  private readonly inboxKey: string;
  /** Carries `unread` marks and `inbox` triage to the user's other browsers. */
  private readonly reads: ReadSync;
  private ciphers = new Map<string, { dek: string; cipher: Promise<Cipher> }>();
  /** Resealed data keys from the list cache, for its rows' first decode. */
  private cachedKeys: ReadonlyMap<string, Uint8Array> = new Map();
  /** Data-key machines: the session folders' key is wrapped for each. */
  private machineCiphers = new Map<string, Cipher>();
  readonly folders: FolderSync;
  /** Open chats, plus the last few closed ones (refs 0) kept warm: going
   * back and in again (phones) would otherwise reload the newest PAGE records. */
  private chats = new Map<string, { store: ChatStore; refs: number }>();
  /** Server rows behind the session list (see listCache.ts). */
  private list: ListState = emptyList();
  /** Rows read one by one (a spawn's poll, a link to a session the list
   * lacks) that no listing has returned yet. A listing that started before
   * the row existed must not drop it again. */
  private fresh = new Map<string, SessionRow>();
  /** Session id → lastSeq whose tail was already read for its latest text. */
  private tailed = new Map<string, number>();
  /** Session id → seq up to which every record was read (or marked seen), so
   * live messages that follow without a gap need no re-read on a refresh. */
  private readTo = new Map<string, number>();
  private hydration: Promise<void> | undefined;
  private listRefresh: Promise<void> | undefined;
  /** The id check's last run (per page load) and whether the server has it. */
  private idCheck = { at: 0, supported: true };
  private readonly token: SessionToken;
  private readonly listCache: ListCache;
  /** Ciphertext of recent chats, so they open without a download. */
  private readonly messageCache: MessageCache;
  private readonly patches: SessionPatches;
  /** What is known of the session list while its cache is being decrypted;
   * undefined once the list (`sessionsKey`) is whole. See sessionPatches.ts. */
  readonly partial: Store<PartialList | undefined>;
  /** Sessions deleted before their cached rows were read. */
  private forgotten = new Set<string>();
  private hydrated = false;
  private stopped = false;
  private pendingPresence = new Map<string, Presence>();
  private readonly live = new Throttle(LIVE_MS, () => this.applyLive());
  private readonly seenSave: Throttle;

  constructor(
    readonly serverUrl: string,
    bearer: string,
    private readonly keys: AccountKeys,
    private readonly qc: QueryClient,
    onExpired: () => void = () => undefined,
  ) {
    const token = (this.token = new SessionToken(serverUrl, bearer, onExpired));
    this.api = new ApiClient(serverUrl, token);
    const owner = `${serverUrl}|${encodeBase64(keys.content.publicKey)}`;
    this.listCache = new ListCache(owner);
    this.messageCache = new MessageCache(owner);
    this.patches = new SessionPatches(qc, sessionsKey);
    this.partial = this.patches.partial;
    this.reads = new ReadSync(this.api, keys.secret, {
      local: () => ({ seen: { ...this.unread.snapshot() }, inbox: Object.fromEntries(this.inbox.states.get()) }),
      apply: (d) => {
        this.unread.merge(d.seen, true);
        this.inbox.merge(d.inbox, newerEntry);
      },
      // Only the whole list can say which sessions are gone.
      keep: () => {
        const list = this.patches.list();
        if (!list) return null;
        const ids = new Set(list.map((x) => x.id));
        return (id) => ids.has(id);
      },
    });
    const seen = localSeenStorage(serverUrl);
    this.seenKey = seen.key;
    this.seenSave = new Throttle(SEEN_SAVE_MS, () => seen.save({ ...this.unread.snapshot() }));
    this.unread = new Unread({ load: seen.load, save: () => (this.seenSave.soon(), this.reads.schedule()) });
    const triage = localTriageStorage(serverUrl);
    this.inboxKey = triage.key;
    this.inbox = new InboxTriage({ load: triage.load, save: (v) => (triage.save(v), this.reads.schedule(TRIAGE_SYNC_MS)) });
    this.folders = new FolderSync(this.api, keys, () => this.machineCiphers);
    this.realtime = new Realtime(serverUrl, token, {
      onUpdate: (b) => void this.onUpdate(b),
      onEphemeral: (e) => this.onEphemeral(e),
      onConnect: (reconnect) => this.onConnect(reconnect),
      onStatus: (s) => this.status.set(s),
    });
  }

  start(): void {
    void this.messageCache.start();
    this.hydration ??= this.hydrate();
    this.realtime.start();
    document.addEventListener("visibilitychange", this.onVisible);
    document.addEventListener("resume", this.onResume);
    window.addEventListener("storage", this.onStorage);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("pageshow", this.onPageShow);
    window.addEventListener("focus", this.onFocus);
    networkConnection()?.addEventListener?.("change", this.onNetworkChange);
    void this.folders.load();
    void this.reads.load();
  }

  stop(): void {
    this.stopped = true;
    this.messageCache.stop();
    this.realtime.stop();
    document.removeEventListener("visibilitychange", this.onVisible);
    document.removeEventListener("resume", this.onResume);
    window.removeEventListener("storage", this.onStorage);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("pageshow", this.onPageShow);
    window.removeEventListener("focus", this.onFocus);
    networkConnection()?.removeEventListener?.("change", this.onNetworkChange);
    this.reads.stop();
    this.live.flush();
    this.seenSave.flush();
  }

  // ---- ciphers --------------------------------------------------------------

  private cipherFor(id: string, wrapped: string | null | undefined, resealed?: Uint8Array): Promise<Cipher> {
    const dek = wrapped ?? "";
    let c = this.ciphers.get(id);
    if (c?.dek !== dek) {
      c = { dek, cipher: createCipher(this.keys, dek, resealed ?? this.cachedKeys.get(dek)) };
      this.ciphers.set(id, c);
    }
    return c.cipher;
  }

  /** Cipher of an already-listed row (sessions and machines share ids space-wise distinct). */
  private knownCipher(id: string): Promise<Cipher> | undefined {
    return this.ciphers.get(id)?.cipher;
  }

  // ---- lists ----------------------------------------------------------------

  /** `cur`: the row as listed now. Its decrypted halves are reused unless
   * `r` brings a newer version, which also keeps a listing that raced a
   * socket update from putting the older one back. */
  private async decodeSession(r: SessionRow, cur?: SessionItem): Promise<SessionItem> {
    const cipher = await this.cipherFor(r.id, r.dataEncryptionKey);
    let meta: SessionMetadata = {};
    let agentState: AgentState = {};
    let undecryptable = false;
    const keepMeta = cur && !cur.undecryptable && cur.metadataVersion >= r.metadataVersion;
    const keepState = cur?.agentStateLoaded && r.agentState && cur.agentStateVersion >= r.agentStateVersion;
    if (keepMeta) meta = cur.meta;
    else {
      try {
        meta = sessionMetadata.parse(await cipher.decrypt(r.metadata));
      } catch {
        undecryptable = true;
      }
    }
    if (keepState) agentState = cur.agentState;
    else if (r.agentState) {
      try {
        agentState = agentStateSchema.parse(await cipher.decrypt(r.agentState));
      } catch {
        /* keep empty */
      }
    }
    return {
      id: r.id,
      active: r.active,
      activeAt: r.activeAt,
      archived: r.archived,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastSeq: r.lastSeq,
      lifecycle: r.lifecycleStateCleartext || meta.lifecycleState || "",
      meta,
      metadataVersion: keepMeta ? cur.metadataVersion : r.metadataVersion,
      agentState,
      agentStateVersion: keepState ? cur.agentStateVersion : r.agentStateVersion,
      agentStateLoaded: !!r.agentState,
      lastMessage: r.lastMessage ? { seq: r.lastMessage.seq, at: r.lastMessage.createdAt } : undefined,
      undecryptable,
    };
  }

  /** Paints the cached list before the first fetch returns: of a long one the
   * rows that can be on screen first (`partial`), then the whole. Bounded by
   * timeouts so a wedged IndexedDB transaction on wake never blocks sync. */
  private async hydrate(): Promise<void> {
    const span = tracer.startSpan("sessions.hydrate", { attributes: { "happy.component": "sync" } });
    try {
      const early = await this.hydrateEarly();
      span.setAttribute("happy.sessions.early", early);
      const cached = await atMost(early ? HYDRATE_REST_MS : HYDRATE_TIMEOUT_MS, this.listCache.load());
      span.setAttribute("happy.cache.hit", !!cached);
      if (!cached) return void span.setOk();
      for (const id of this.forgotten) cached.rows.delete(id);
      this.list = { rows: cached.rows, fullAt: cached.fullAt };
      this.cachedKeys = cached.keys;
      span.setAttribute("happy.sessions.count", cached.rows.size);
      if (this.patches.list()) return void span.setOk();
      const known = new Set(this.patches.partial.get()?.current?.map((s) => s.id));
      const items = await mapSliced([...cached.rows.values()].filter((r) => !known.has(r.id)), (r) => this.decodeSession(r));
      if (!this.stopped) this.patches.complete(cached.rows.keys(), new Map(items.map((s) => [s.id, s])), byActivity);
      span.setOk();
    } catch (err) {
      span.recordError(err);
    } finally {
      this.cachedKeys = new Map();
      this.hydrated = true;
      this.forgotten.clear();
      span.end();
    }
  }

  /** How many sessions it put up. */
  private async hydrateEarly(): Promise<number> {
    const early = await atMost(
      HYDRATE_TIMEOUT_MS,
      this.listCache.loadEarly((sealed) => decryptLegacyJson(sealed, this.keys.secret) as string[]),
    );
    if (!early || this.stopped) return 0;
    this.cachedKeys = early.keys;
    const items = await mapSliced(early.rows, (r) => this.decodeSession(r));
    // Folders shape the list: with them from the start, nothing moves into one later.
    await atMost(HYDRATE_TIMEOUT_MS, this.folders.peek());
    if (this.stopped) return 0;
    this.patches.showCurrent(byActivity(items));
    await painted();
    return items.length;
  }

  /** For a page about one session while the list is partial: decrypts it now,
   * from the cache or else the server. The page reads it from `partial`. */
  async openEarly(id: string): Promise<void> {
    if (this.patches.list() || this.patches.find(id)) return;
    const cached = await atMost(HYDRATE_TIMEOUT_MS, this.listCache.loadRow(id));
    const row = cached?.row ?? (await this.api.getSession(id).catch(() => null));
    if (!row || this.patches.list()) return;
    await this.cipherFor(row.id, row.dataEncryptionKey, cached?.key);
    const item = await this.decodeSession(row);
    if (!this.stopped && !this.patches.find(id)) this.patches.showOpened(item);
  }

  /** A delta since the newest row seen (a full lite listing only when nothing
   * is cached), the live sessions' full rows, and now and then the id check
   * (see listCache.ts), which may re-read a few rows. */
  async fetchSessions(signal?: AbortSignal): Promise<SessionItem[]> {
    return tracer.withSpan("sessions.sync", { attributes: { "happy.component": "sync" } }, async (span) => {
      await (this.hydration ??= this.hydrate());
      const startedAt = Date.now();
      const changedSince = changedSinceFor(this.list, startedAt, this.idCheck.supported ? Infinity : FULL_SYNC_MS);
      let full = changedSince === undefined;
      const checkIds = !full && this.idCheck.supported && startedAt - this.idCheck.at > ID_CHECK_MS;
      span.setAttributes({ "happy.sync.full": full, "happy.sync.id_check": checkIds });
      const held = full ? [] : likelyListed(this.list.rows.values(), Math.min(changedSince!, startedAt - ACTIVE_MS));
      const known = knownVersions(held);
      const [listed, live, ids] = await Promise.all([
        this.api.listSessions({ changedSince, known, signal, traceParent: span.context }).then((r) => fillKnown(r, held)),
        this.api.listActiveSessions(known, signal, span.context).then((r) => fillKnown(r, held), () => null),
        checkIds ? this.api.listSessionIds(signal, span.context) : undefined,
      ]);
      let rows = mergeRows(this.list.rows, listed, live, full);
      const touched = new Set([...listed, ...(live ?? [])].map((r) => r.id));
      if (ids === null) this.idCheck.supported = false;
      if (ids) {
        this.idCheck.at = startedAt;
        const checked = checkRows(rows, ids, touched);
        rows = checked.rows;
        for (const id of checked.changed) touched.add(id);
        if (checked.refetch.length > MAX_REFETCH) {
          rows = mergeRows(rows, await this.api.listSessions({ signal, traceParent: span.context }), live, true);
          full = true;
        } else if (checked.refetch.length) {
          const fresh = await Promise.all(checked.refetch.map((id) => this.api.getSession(id, signal, span.context).catch(() => null)));
          const got = fresh.filter((r): r is SessionRow => r !== null);
          rows = mergeRows(rows, got, null, false);
          for (const r of got) touched.add(r.id);
        }
      }
      for (const [id, r] of this.fresh) {
        if (touched.has(id)) this.fresh.delete(id);
        else if (!rows.has(id)) {
          rows.set(id, r);
          touched.add(id);
        }
      }
      this.list = { rows, fullAt: full || ids ? startedAt : this.list.fullAt };
      if (full || ids) void this.messageCache.prune((id) => this.list.rows.has(id));
      if (full) for (const id of rows.keys()) touched.add(id);
      const byId = () => new Map((this.patches.list() ?? []).map((s) => [s.id, s]));
      const before = byId();
      const decoded = new Map<string, SessionItem>();
      await mapSliced(
        [...this.list.rows.values()].filter((r) => touched.has(r.id) || !before.has(r.id)),
        async (r) => decoded.set(r.id, await this.decodeSession(r, before.get(r.id))),
      );
      // Read again: the socket kept patching the list while rows were decoding.
      const current = byId();
      const items: SessionItem[] = [];
      for (const id of this.list.rows.keys()) {
        const cur = current.get(id);
        const it = decoded.get(id);
        const item = it && cur ? mergeListed(it, cur) : (it ?? cur);
        if (item) items.push(item);
      }
      span.setAttributes({ "happy.sessions.count": items.length, "happy.sessions.touched": touched.size });
      void this.readNewMessages(items);
      this.settleSpawns(items.map((s) => s.id));
      this.saveList(items);
      return byActivity(items);
    });
  }

  /** Coalesces list refreshes (new-session bursts, reconnects, spawns) into
   * one fetch after `delayMs`, queued behind a running one rather than
   * cancelling it: a cancelled full listing restarts from its first page. */
  private refreshList(delayMs = 300): Promise<void> {
    this.listRefresh ??= new Promise<void>((resolve) => {
      setTimeout(() => {
        const run = async () => {
          const deadline = Date.now() + 25_000;
          while (this.qc.isFetching({ queryKey: sessionsKey }) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 200));
          }
          this.listRefresh = undefined;
          await this.qc.invalidateQueries({ queryKey: sessionsKey }).catch(() => undefined);
        };
        void run().then(resolve);
      }, delayMs);
    });
    return this.listRefresh;
  }

  /** Persists the rows with the message stamps the socket has moved since.
   * `this.list.rows` is always the whole list: it is set only once it is read in full. */
  private saveList(items: readonly SessionItem[] | undefined = this.patches.list()): void {
    if (!this.list.fullAt) return;
    const { rows } = this.list;
    for (const it of items ?? []) {
      const r = rows.get(it.id);
      if (!r || !it.lastSeq || it.lastSeq <= (r.lastSeq ?? 0)) continue;
      const m = it.lastMessage;
      rows.set(it.id, { ...r, lastSeq: it.lastSeq, lastMessage: m && m.seq > (r.lastMessage?.seq ?? 0) ? { seq: m.seq, createdAt: m.at } : r.lastMessage });
    }
    const early = items && earlyRows(items);
    void this.listCache
      .save(this.list.fullAt, rows, async (r) => (await this.cipherFor(r.id, r.dataEncryptionKey)).resealed, early && { ids: early.ids, kin: encryptLegacyJson(early.kin, this.keys.secret) })
      .catch(() => undefined);
  }

  private saveChat(id: string, store: ChatStore): void {
    const chat = store.snapshot();
    if (chat) void this.messageCache.save(id, chat);
  }

  /** Shows what open chats missed without waiting for the socket's dial. */
  private readAhead(): void {
    if (this.realtime.connected && this.realtime.quietMs() < DOUBTFUL_MS) return;
    for (const { store, refs } of this.chats.values()) if (refs > 0) store.readAhead();
  }

  /** Drops a deleted session (deltas never report deletions). */
  private forgetRow(id: string): void {
    void this.messageCache.prune((x) => x !== id);
    this.fresh.delete(id);
    this.readTo.delete(id);
    this.tailed.delete(id);
    this.patches.remove(id);
    if (!this.hydrated) this.forgotten.add(id);
    this.ciphers.delete(id);
    if (this.list.rows.delete(id)) this.saveList();
  }

  /** Shows a row read on its own without waiting for the next listing (the
   * list only refetches on socket events). Rows already listed stay as they
   * are: the listing and the socket keep them current. */
  private async showRow(r: SessionRow): Promise<void> {
    if (!this.list.rows.has(r.id)) {
      this.fresh.set(r.id, r);
      this.list.rows.set(r.id, r);
    }
    if (this.qc.getQueryData<SessionItem[]>(sessionsKey)?.some((s) => s.id === r.id)) return;
    const it = await this.decodeSession(this.list.rows.get(r.id) ?? r);
    this.qc.setQueryData<SessionItem[]>(sessionsKey, (l) => (!l || l.some((s) => s.id === it.id) ? l : byActivity([...l, it])));
  }

  /** For a session the list lacks: reads its row and lists it. False only
   * when the server says it does not exist (or is not this account's). */
  async lookupSession(id: string): Promise<boolean> {
    try {
      await this.showRow(await this.api.getSession(id));
      return true;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return false;
      throw e;
    }
  }

  /** The chat needs a dead session's agentState, which the lite list omits.
   * A 404 means it was deleted while this tab was away (deltas can't say). */
  private async loadAgentState(id: string): Promise<void> {
    const r = await this.api.getSession(id).catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404) this.forgetRow(id);
      return null;
    });
    if (!r) return;
    const c = await this.cipherFor(r.id, r.dataEncryptionKey);
    const state = r.agentState ? agentStateSchema.parse(await c.decrypt(r.agentState).catch(() => ({}))) : {};
    this.patchSession(id, (s) => (r.agentStateVersion >= s.agentStateVersion ? { ...s, agentState: state, agentStateVersion: r.agentStateVersion, agentStateLoaded: true } : s));
  }

  /** What a listing leaves out: unread counts, newest message times, latest
   * texts. The unread pass reads most of the tails the stamps need, so only
   * the rest is fetched again. */
  private async readNewMessages(items: readonly SessionItem[]): Promise<void> {
    await this.reads.ready;
    const unread = this.unread.reconcile(items, this.viewing);
    const counting = new Set(unread.map((t) => t.id));
    for (const s of items) if (!counting.has(s.id)) this.noteRead(s.id, s.lastSeq);
    await Promise.all([this.countUnread(unread), this.stampLastMessages(items.filter((s) => !counting.has(s.id)))]);
    if (counting.size) await this.stampLastMessages((this.patches.list() ?? []).filter((s) => counting.has(s.id)));
  }

  /** Reads each live session's newest message time (one row per session,
   * small concurrency) and patches it into the list. A running session whose
   * `lastTurn` may be stale gets a short tail read for its latest text. */
  private async stampLastMessages(items: readonly SessionItem[]): Promise<void> {
    const wantsText = (s: SessionItem) =>
      s.active && !s.latestText && this.tailed.get(s.id) !== s.lastSeq && (s.lastMessage?.at ?? Infinity) > (s.meta.lastTurn?.updatedAt ?? 0);
    const todo = items.filter((s) => !s.archived && s.lastSeq && (s.lastMessage?.seq !== s.lastSeq || wantsText(s)));
    const queries = todo.map((s) => {
      const limit = wantsText(s) ? TAIL_ROWS : 1;
      return { sessionId: s.id, afterSeq: s.lastSeq! - limit, limit, seq: s.lastSeq!, since: s.meta.lastTurn?.updatedAt ?? 0 };
    });
    // Best effort: without it the list falls back to updatedAt and lastTurn.
    await this.api
      .readPages(queries, async ({ sessionId, limit, seq, since }, { messages }) => {
        const row = messages.find((m) => m.seq === seq) ?? messages.at(-1);
        if (row) this.patchLive(sessionId, (x) => stamped(x, row));
        if (limit === 1) return;
        this.tailed.set(sessionId, seq);
        for (const m of messages.toReversed()) {
          if (m.createdAt <= since) break;
          const n = await this.decodeRow(sessionId, m.content);
          if (!n || !rowText(n)) continue;
          this.patchLive(sessionId, (x) => ({ ...x, latestText: newerText(x.latestText, m.seq, m.createdAt, n) }));
          break;
        }
      })
      .catch(() => undefined);
  }

  // ---- unread ---------------------------------------------------------------

  private noteRead(id: string, seq: number | undefined): void {
    if (seq && seq > (this.readTo.get(id) ?? 0)) this.readTo.set(id, seq);
  }

  private markSeen(id: string, seq: number | undefined): void {
    this.unread.markSeen(id, seq);
    this.noteRead(id, seq);
  }

  /** An open chat in a visible tab is being read. */
  private viewing = (id: string): boolean => (this.chats.get(id)?.refs ?? 0) > 0 && document.visibilityState === "visible";

  private recordLifecycle(event: string): void {
    tracer.recordEvent("app.lifecycle", {
      "happy.component": "lifecycle",
      "happy.lifecycle.event": event,
      "happy.ws.connected": this.realtime.connected,
      "happy.ws.quiet_ms": this.realtime.quietMs(),
      "happy.browser.online": globalThis.navigator?.onLine ?? true,
    });
  }

  private onOnline = (): void => {
    this.recordLifecycle("online");
    this.readAhead();
    this.realtime.nudge({ reason: "online", force: true });
    if (this.qc.getQueryState(sessionsKey)?.status === "error") void this.refreshList(0);
  };

  private onOffline = (): void => {
    this.recordLifecycle("offline");
  };

  private onPageShow = (e: PageTransitionEvent): void => {
    if (!e.persisted && this.realtime.connected) return;
    this.recordLifecycle(e.persisted ? "pageshow_bfcache" : "pageshow");
    this.realtime.nudge({ reason: "pageshow", force: e.persisted });
  };

  private onResume = (): void => {
    this.recordLifecycle("resume");
    this.realtime.nudge({ reason: "resume" });
  };

  private onFocus = (): void => {
    if (this.realtime.connected && this.realtime.quietMs() <= FOCUS_QUIET_MS) return;
    this.recordLifecycle("focus");
    this.realtime.nudge({ reason: "focus" });
  };

  private onNetworkChange = (): void => {
    this.recordLifecycle("network_change");
    this.realtime.nudge({ reason: "network_change", force: !this.realtime.connected });
  };

  private onVisible = (): void => {
    this.realtime.visibilityChanged();
    if (document.visibilityState !== "visible") {
      this.recordLifecycle("hidden");
      this.seenSave.flush();
      this.saveList();
      for (const [id, { store }] of this.chats) this.saveChat(id, store);
      return void this.reads.flush(true);
    }
    this.recordLifecycle("visible");
    this.readAhead();
    this.realtime.nudge({ reason: "visible" });
    if (this.qc.getQueryState(sessionsKey)?.status === "error") void this.refreshList(0);
    const list = this.patches.list() ?? [];
    for (const s of list) if (this.viewing(s.id)) this.markSeen(s.id, s.lastSeq);
  };

  private onStorage = (e: StorageEvent): void => {
    if (e.key === this.inboxKey) return this.inbox.reload();
    if (e.key !== this.seenKey || !e.newValue) return;
    try {
      const seen = parseSeen(JSON.parse(e.newValue));
      if (seen) this.unread.merge(seen);
    } catch {
      /* ignore a malformed write */
    }
  };

  private async decodeRow(id: string, content: string): Promise<Normalized | null> {
    const cipher = this.knownCipher(id);
    if (!cipher) return null;
    try {
      return normalizeRecord(await (await cipher).decrypt(content));
    } catch {
      return null;
    }
  }

  /** Counts a live message. One that follows the records already read, without
   * a gap, is read too: the next refresh need not fetch it again. */
  private countLive(id: string, seq: number, row: Normalized | null): void {
    if (row && this.tailed.get(id) === seq - 1) this.tailed.set(id, seq);
    if (this.viewing(id)) return this.markSeen(id, seq);
    const reply = !!row && isReply(row);
    if (row && this.readTo.get(id) === seq - 1) {
      this.readTo.set(id, seq);
      this.unread.addFetched(id, reply ? [seq] : [], seq, false);
    } else if (reply) this.unread.addLive(id, seq);
  }

  /** Reads the records after each session's seen mark (one page each) and
   * counts the agent replies among them. */
  private async countUnread(todo: readonly { id: string; after: number }[]): Promise<void> {
    const queries = todo.map((t) => ({ sessionId: t.id, afterSeq: t.after, limit: 200 }));
    // Best effort: the badge catches up on the next list refresh.
    await this.api
      .readPages(queries, async ({ sessionId, afterSeq }, { messages, hasMore }) => {
        const rows = await Promise.all(messages.map((m) => this.decodeRow(sessionId, m.content)));
        const replies = messages.filter((_, i) => rows[i] && isReply(rows[i])).map((m) => m.seq);
        const last = rows.findLastIndex((n) => n && rowText(n));
        const m = messages[last];
        if (m) this.patchLive(sessionId, (x) => ({ ...x, latestText: newerText(x.latestText, m.seq, m.createdAt, rows[last]!) }));
        const end = messages.at(-1);
        if (end && !hasMore) {
          this.patchLive(sessionId, (x) => stamped(x, end));
          this.noteRead(sessionId, end.seq);
        }
        this.unread.addFetched(sessionId, replies, end?.seq ?? afterSeq, hasMore);
      }, "unread")
      .catch(() => undefined);
  }

  async fetchMachines(signal?: AbortSignal): Promise<MachineItem[]> {
    return tracer.withSpan("machines.sync", { attributes: { "happy.component": "sync" } }, async (span) => {
      const rows = await this.api.listMachines(signal, span.context);
      span.setAttribute("happy.machines.count", rows.length);
      return Promise.all(rows.map((r) => this.decodeMachine(r)));
    });
  }

  /** Removes a machine from the account's list at once; the server's
   * `machine-deleted` update tells the other tabs. */
  async forgetMachine(machineId: string): Promise<void> {
    try {
      await this.api.deleteMachine(machineId);
    } catch (e) {
      if (!(e instanceof Error && "status" in e && e.status === 404)) throw e;
    }
    this.machineCiphers.delete(machineId);
    this.qc.setQueryData<MachineItem[]>(machinesKey, (l) => l?.filter((m) => m.id !== machineId));
  }

  /** Renames a machine (`null` gives the name back to its daemon); see
   * machineRename.ts. A version mismatch retries on the ack's metadata. */
  async renameMachine(machineId: string, name: string | null): Promise<void> {
    const row = (await this.api.listMachines()).find((m) => m.id === machineId);
    if (!row) throw new Error("machine not found");
    const cipher = await this.cipherFor(row.id, row.dataEncryptionKey);
    let current = { metadata: row.metadata, version: row.metadataVersion };
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw: unknown = await cipher.decrypt(current.metadata);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("machine metadata is unreadable");
      const next = renameMachineMeta(raw as Record<string, unknown>, name);
      const ack = await this.realtime.updateMachineMetadata(machineId, await cipher.encrypt(next), current.version);
      if (ack.result === "success") {
        const meta = machineMetadata.parse(next);
        const version = ack.version ?? current.version + 1;
        this.qc.setQueryData<MachineItem[]>(machinesKey, (l) => l?.map((m) => (m.id === machineId && version >= m.metadataVersion ? { ...m, meta, metadataVersion: version } : m)));
        return;
      }
      if (ack.result !== "version-mismatch" || !ack.metadata || ack.version === undefined) throw new Error(ack.message ?? `rename failed: ${ack.result}`);
      current = { metadata: ack.metadata, version: ack.version };
    }
    throw new Error("machine metadata kept changing; try again");
  }

  /** Lets the device behind `target` into this account (see lib/auth/approve.ts). */
  /** The master secret as the user keeps it. Only for the recovery sheet. */
  recoveryKey(): string {
    return formatRecoveryKey(this.keys.secret);
  }

  async recoveryKeyWorks(signal?: AbortSignal): Promise<boolean> {
    return opensAccount(this.serverUrl, this.keys.secret, await this.token.get(), signal);
  }

  async approveLink(target: LinkTarget): Promise<void> {
    const answer = sealLinkAnswer(target, this.keys);
    await this.api.approveLink(target.kind, encodeBase64(target.publicKey), encodeBase64(answer));
    if (target.kind === "terminal") void this.qc.invalidateQueries({ queryKey: machinesKey });
  }

  private async decodeMachine(r: MachineRow): Promise<MachineItem> {
    const cipher = await this.cipherFor(r.id, r.dataEncryptionKey);
    if (cipher.variant === "dataKey" && !this.machineCiphers.has(r.id)) {
      this.machineCiphers.set(r.id, cipher);
      void this.folders.ensureWraps();
    }
    let meta: MachineMetadata = {};
    try {
      meta = machineMetadata.parse(await cipher.decrypt(r.metadata));
    } catch {
      /* undecryptable machine: show its id */
    }
    return { id: r.id, active: r.active, activeAt: r.activeAt, meta, metadataVersion: r.metadataVersion };
  }

  /** A session as it is known now, whether or not the whole list is. */
  findSession(id: string): SessionItem | undefined {
    return this.patches.find(id);
  }

  /** Every session decrypted so far. */
  knownSessions(): readonly SessionItem[] {
    return this.patches.list() ?? this.partial.get()?.current ?? [];
  }

  /** An edit shown before the server has it. A listing on its way would undo it, so that is dropped. */
  async editSession(id: string, fn: SessionPatch): Promise<void> {
    if (this.patches.list()) await this.qc.cancelQueries({ queryKey: sessionsKey });
    this.patchSession(id, fn);
  }

  /** Takes a session off the list before the server has. The result puts it back. */
  async unlistSession(id: string): Promise<() => void> {
    if (this.patches.list()) await this.qc.cancelQueries({ queryKey: sessionsKey });
    return this.patches.remove(id);
  }

  /** The user's own edits: shown at once. */
  patchSession(id: string, fn: SessionPatch): void {
    this.patches.add(id, fn);
    this.patches.apply();
  }

  /** Socket and background updates: shown within LIVE_MS. */
  private patchLive(id: string, fn: SessionPatch): void {
    this.patches.add(id, fn);
    this.live.soon();
  }

  private applyLive(): void {
    if (this.pendingPresence.size) {
      this.presence.set(new Map([...this.presence.get(), ...this.pendingPresence]));
      this.pendingPresence.clear();
    }
    this.patches.apply();
  }

  /** Provider profiles and per-agent choices from the account settings
   * (a synced blob, legacy secretbox under the master secret). */
  async fetchAccountSettings(signal?: AbortSignal): Promise<AccountSettings> {
    const res = await this.api.getAccountSettings(signal);
    if (!res.settings) return EMPTY_SETTINGS;
    const cipher = await createCipher(this.keys, null);
    return decodeAccountSettings(await cipher.decrypt(res.settings));
  }

  /** Applies `edit` (a pure function of the decrypted blob, see
   * profileEdit.ts) with a version-checked write; on a conflict it re-runs on
   * the newer blob. Keys this client does not know pass through untouched,
   * and a blob it cannot decrypt is never overwritten. */
  async updateAccountSettings(edit: (raw: Record<string, unknown>) => Record<string, unknown>): Promise<AccountSettings> {
    const cipher = await createCipher(this.keys, null);
    const res = await this.api.getAccountSettings();
    let blob = res.settings;
    let version = res.settingsVersion;
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw: unknown = blob ? await cipher.decrypt(blob) : {};
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("The account settings could not be read, so they were left unchanged");
      const next = edit(structuredClone(raw as Record<string, unknown>));
      const r = await this.api.updateAccountSettings(await cipher.encrypt(next), version);
      if (r.success) {
        const decoded = decodeAccountSettings(next);
        this.qc.setQueryData(accountSettingsKey, decoded);
        return decoded;
      }
      if (r.error !== "version-mismatch") throw new Error(r.error || "The server did not save the settings");
      blob = r.currentSettings;
      version = r.currentVersion ?? version;
    }
    throw new Error("The settings kept changing on another device; try again");
  }

  // ---- socket ---------------------------------------------------------------

  private onConnect(reconnect: boolean): void {
    tracer.recordEvent("realtime.on_connect", {
      "happy.component": "sync",
      "happy.ws.reconnect": reconnect,
      "happy.chats.open": this.chats.size,
    });
    if (!reconnect) {
      // Recover initial fetches that may have failed if the app opened offline.
      const sessState = this.qc.getQueryState(sessionsKey);
      if (sessState?.status === "error") void this.refreshList(0);
      if (this.qc.getQueryState(machinesKey)?.status === "error") void this.qc.invalidateQueries({ queryKey: machinesKey });
      if (this.folders.state.get().status === "error") void this.folders.load();
      return;
    }
    for (const { store, refs } of this.chats.values()) if (refs > 0) void store.catchUp();
    const listed = this.refreshList();
    // One link carries it all, and these say little new: after what is on screen.
    void atMost(RECONNECT_REST_MS, listed).then(() => {
      if (this.stopped) return;
      void this.folders.load();
      void this.reads.load();
      void this.qc.invalidateQueries({ queryKey: machinesKey });
    });
  }

  private async onUpdate(b: UpdateBody): Promise<void> {
    switch (b.t) {
      case "new-message": {
        await this.chats.get(b.sid)?.store.onSocketMessage(b.message);
        const row = await this.decodeRow(b.sid, b.message.content);
        this.countLive(b.sid, b.message.seq, row);
        this.patchLive(b.sid, (s) => ({
          ...s,
          latestText: newerText(s.latestText, b.message.seq, b.message.createdAt, row),
          updatedAt: b.message.createdAt,
          lastSeq: Math.max(s.lastSeq ?? 0, b.message.seq),
          lastMessage: s.lastMessage && s.lastMessage.seq > b.message.seq ? s.lastMessage : { seq: b.message.seq, at: b.message.createdAt },
        }));
        return;
      }
      case "archive-session":
        this.patchLive(b.sid, (s) => ({ ...s, archived: b.archived, active: b.archived ? false : s.active }));
        return;
      case "delete-session":
        this.forgetRow(b.sid);
        return;
      case "update-session": {
        const cipher = this.knownCipher(b.id);
        if (!cipher) {
          void this.refreshList();
          return;
        }
        const c = await cipher;
        const md = b.metadata;
        const as = b.agentState;
        const meta = md?.value ? sessionMetadata.parse(await c.decrypt(md.value).catch(() => ({}))) : undefined;
        this.patchRow(b.id, md, as);
        const state = as ? (as.value ? agentStateSchema.parse(await c.decrypt(as.value).catch(() => ({}))) : {}) : undefined;
        this.patchLive(b.id, (s) => {
          const next = { ...s };
          if (md && meta && md.version >= s.metadataVersion) {
            next.meta = meta;
            next.metadataVersion = md.version;
            if (meta.lifecycleState) next.lifecycle = meta.lifecycleState;
          }
          if (as && state && as.version >= s.agentStateVersion) {
            next.agentState = state;
            next.agentStateVersion = as.version;
          }
          return next;
        });
        return;
      }
      case "update-account":
        if (b.settings) void this.qc.invalidateQueries({ queryKey: accountSettingsKey });
        return;
      case "new-session":
      case "new-machine":
      case "machine-deleted":
        if (b.t === "new-session") void this.refreshList();
        else void this.qc.invalidateQueries({ queryKey: machinesKey });
        return;
      case "kv-batch-update":
        for (const c of b.changes) {
          if (c.key === FOLDERS_KV_KEY) await this.folders.onKvChange(c.value, c.version);
          else if (isReadKey(c.key)) this.reads.onKvChange(c.value, c.version, c.key);
        }
        return;
      case "update-machine": {
        const md = b.metadata;
        const cipher = this.knownCipher(b.machineId);
        if (!md?.value || !cipher) return;
        const meta = machineMetadata.parse(await (await cipher).decrypt(md.value).catch(() => ({})));
        this.qc.setQueryData<MachineItem[]>(machinesKey, (l) =>
          l?.map((m) => (m.id === b.machineId && md.version >= m.metadataVersion ? { ...m, meta, metadataVersion: md.version } : m)),
        );
        return;
      }
    }
  }

  /** Keeps the listed row's ciphertext as new as the socket's: it is what the
   * cache saves and what a refresh need not download again. */
  private patchRow(id: string, md: SealedField, as: SealedField): void {
    const r = this.list.rows.get(id);
    if (!r) return;
    const next = { ...r };
    if (md?.value && md.version > r.metadataVersion) Object.assign(next, { metadata: md.value, metadataVersion: md.version });
    if (as && as.version > r.agentStateVersion) Object.assign(next, { agentState: as.value ?? "", agentStateVersion: as.version });
    this.list.rows.set(id, next);
  }

  private onEphemeral(e: Ephemeral): void {
    switch (e.type) {
      case "activity":
        this.onAlive(e.id, e.active, e.activeAt, e.thinking, e.background);
        return;
      case "alive-batch":
        for (const a of e.sessions) this.onAlive(a.id, true, a.activeAt, a.thinking, a.background);
        return;
      case "machine-activity":
        this.qc.setQueryData<MachineItem[]>(machinesKey, (l) =>
          l?.map((m) => (m.id === e.id ? { ...m, active: e.active, activeAt: e.activeAt } : m)),
        );
        return;
      case "message-stream":
        void this.chats.get(e.id)?.store.onStream(e.message);
        return;
    }
  }

  private onAlive(id: string, active: boolean, activeAt: number, thinking: boolean | undefined, background = 0): void {
    this.pendingPresence.set(id, { activeAt, thinking: active && thinking === true, background: active ? background : 0 });
    this.patchLive(id, (s) => (s.active === active && s.activeAt === activeAt ? s : { ...s, active, activeAt }));
  }

  // ---- chats ----------------------------------------------------------------

  /** One bounded read for a Home preview. Never opens the chat, changes
   * read markers, or saves decrypted requests. Skip partial tails rather
   * than showing a request that may already have been superseded. */
  async lastUserRequest(session: SessionItem): Promise<string | undefined> {
    const seq = session.lastSeq;
    if (session.latestText?.mine && (!seq || session.latestText.seq === seq)) return session.latestText.text;
    if (!seq) return;
    const limit = 80;
    const { messages, hasMore } = await this.api.getMessages(session.id, seq - limit, limit);
    if (hasMore || messages.at(-1)?.seq !== seq) return;
    for (const message of messages.toReversed()) {
      const row = await this.decodeRow(session.id, message.content);
      if (!row) return;
      if (row.role !== "user") continue;
      const text = rowText(row);
      if (text?.mine) return text.text;
    }
  }

  /** Sends one plain user message without opening the chat (Inbox replies);
   * an open chat picks the row up from the socket. */
  async sendText(session: Pick<SessionItem, "id">, text: string): Promise<void> {
    // Listed sessions always have their cipher; never guess one (a wrong
    // key would write a row the agent cannot read).
    const known = this.knownCipher(session.id);
    if (!known) throw new Error("This session isn't loaded yet; try again in a moment");
    const cipher = await known;
    await this.api.sendMessage(session.id, await cipher.encrypt(userRecord(text), this.readsCompact(session.id)), crypto.randomUUID());
  }

  /** Whether the session's agent takes compressed messages and image references. */
  private readsCompact(sessionId: string): boolean {
    const meta = this.findSession(sessionId)?.meta;
    // An older agent that resumes the session keeps `wire` but not `version`.
    return (meta?.wire ?? 0) >= 1 && meta?.wireBy !== undefined && meta.wireBy === meta.version;
  }

  /** An image stored apart from its message, as a `data:` URL. */
  async blobImage(sessionId: string, ref: BlobRef, signal?: AbortSignal): Promise<string> {
    const [{ loadBlob }, cipher] = await Promise.all([import("./blobs"), this.knownCipher(sessionId)]);
    if (!cipher) throw new Error("This session isn't loaded yet");
    return loadBlob(this.api, cipher, sessionId, ref, signal);
  }

  /** Ref-counted; call release() when the chat view unmounts. */
  async openChat(session: SessionItem, dek?: string | null): Promise<{ store: ChatStore; release: () => void }> {
    let entry = this.chats.get(session.id);
    if (!entry) {
      const cipher = (await this.knownCipher(session.id)) ?? (await this.cipherFor(session.id, dek));
      // A concurrent open may have won the await; share its store.
      entry = this.chats.get(session.id);
      if (!entry) {
        const compact: CompactWire = {
          enabled: () => this.readsCompact(session.id),
          upload: async (images) => (await import("./blobs")).uploadImages(this.api, cipher, session.id, images),
        };
        entry = { store: new ChatStore(session.id, this.api, cipher, (images) => this.storeImages(session.id, images), compact, () => this.messageCache.load(session.id), session.meta.flavor), refs: 0 };
        this.chats.set(session.id, entry);
        const { store } = entry;
        const link = networkConnection();
        const constrained = link?.saveData || (link?.downlink ?? Infinity) <= 2 || ["slow-2g", "2g", "3g"].includes(link?.effectiveType ?? "");
        void store.open(session.lastSeq, constrained);
        // Now, not only on leaving: a page that is reloaded has no time to write.
        const stop = store.meta.subscribe(() => {
          if (store.meta.get().loading) return;
          stop();
          this.saveChat(session.id, store);
        });
        if (!session.agentStateLoaded) void this.loadAgentState(session.id);
      }
    } else if (entry.refs === 0) {
      entry.store.setViewing(true);
      // Warm: the socket kept it current; fetch only what a drop may have missed.
      void entry.store.catchUp();
    }
    // Most recently used last, so eviction drops the oldest closed chat.
    this.chats.delete(session.id);
    this.chats.set(session.id, entry);
    entry.refs++;
    if (this.viewing(session.id)) this.markSeen(session.id, session.lastSeq);
    const e = entry;
    return {
      store: e.store,
      release: () => {
        if (--e.refs > 0) return;
        e.store.setViewing(false);
        this.saveChat(session.id, e.store);
        const idle = [...this.chats].filter(([, c]) => c.refs <= 0);
        for (const [id] of idle.slice(0, Math.max(0, idle.length - WARM_CHATS))) {
          this.saveChat(id, this.chats.get(id)!.store);
          this.chats.delete(id);
        }
      },
    };
  }

  // ---- RPC ------------------------------------------------------------------

  private async rpc<I extends DescMessage, O extends DescMessage>(
    scopeId: string,
    name: string,
    pick: (p: Protos) => [I, O],
    init: MessageInitShape<I>,
    timeoutMs?: number,
    /** Return replies that carry an `error` instead of throwing (bash: exit codes). */
    keepErrors = false,
  ): Promise<MessageShape<O>> {
    const p = await loadProtos();
    const [input, output] = pick(p);
    const { create, toJson, fromJson } = p;
    const cipher = this.knownCipher(scopeId);
    if (!cipher) throw new RpcError("unknown session or machine");
    const c = await cipher;
    const params = await c.encrypt(toJson(input, create(input, init)));
    const result = (await c.decrypt(await this.realtime.rpc(`${scopeId}:${name}`, params, timeoutMs))) as unknown;
    if (!keepErrors && result && typeof result === "object" && "error" in result && typeof result.error === "string" && result.error) {
      throw new RpcError(result.error);
    }
    return fromJson(output, (result ?? {}) as JsonObject, { ignoreUnknownFields: true });
  }

  /** Untyped JSON RPC (machine usage/model calls). Returns the decrypted
   * result as-is: callers interpret `success`/`error` themselves, because
   * some (get-codex-models) put a notice in `error` on success. */
  async rpcJson(scopeId: string, name: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    let cipher = this.knownCipher(scopeId);
    if (!cipher) {
      // Machine ciphers exist once the machine list has loaded.
      await this.qc.ensureQueryData({ queryKey: machinesKey, queryFn: ({ signal }) => this.fetchMachines(signal) });
      cipher = this.knownCipher(scopeId);
    }
    if (!cipher) throw new RpcError("unknown session or machine");
    const c = await cipher;
    return (await c.decrypt(await this.realtime.rpc(`${scopeId}:${name}`, await c.encrypt(params), timeoutMs))) as unknown;
  }

  claudeUsageLimits(machineId: string) {
    return this.rpcJson(machineId, "get-claude-usage-limits", {}, 20_000);
  }

  codexUsage(machineId: string) {
    return this.rpcJson(machineId, "get-codex-usage", {}, 75_000);
  }

  agyUsage(machineId: string) {
    return this.rpcJson(machineId, "get-agy-usage", {}, 20_000);
  }

  queryUsage(params?: { sessionId?: string; startTime?: number; endTime?: number; groupBy?: "hour" | "day" }, signal?: AbortSignal) {
    return this.api.queryUsage(params, signal);
  }

  async codexModels(machineId: string, directory: string | undefined, profileId: string | undefined, refresh: boolean, readySessionId?: string) {
    try {
      return await this.rpcJson(machineId, "get-codex-models", { refresh, directory, profileId }, 30_000);
    } catch (error) {
      // A running Pod can still answer while the machine handler is offline.
      // Project the catalog there so large model instructions never cross the wire.
      if (!readySessionId || !(error instanceof RpcError) || error.code !== "handler_offline") throw error;
      const command = `/opt/happy/bin/codex debug models | /usr/bin/jq -ce '[.models[] | {
        slug, display_name, displayName, visibility, hidden, showInPicker, show_in_picker,
        supported_reasoning_levels, supportedReasoningEfforts, default_reasoning_level, defaultReasoningEffort
      }]'`;
      const result = await this.bash(readySessionId, command, "");
      if (!result.success || result.stdoutTruncated || !result.stdout) throw error;
      return { success: true, models: JSON.parse(result.stdout) as unknown };
    }
  }

  listedModels(machineId: string, agent: "agy" | "perplexity") {
    return this.rpcJson(machineId, `get-${agent}-models`, { refresh: false }, 30_000);
  }

  // Machine updates (machineUpdates.ts): each call returns the cached status
  // at once; updates run as jobs on the daemon.
  async providerVersions(machineId: string, refresh: boolean) {
    return parseVersions(await this.rpcJson(machineId, "get-provider-versions", { refresh }, refresh ? 30_000 : 15_000));
  }

  async updateProvider(machineId: string, provider: string) {
    return parseProviderUpdate(await this.rpcJson(machineId, "update-provider", { provider }, 20_000));
  }

  async daemonVersion(machineId: string, refresh: boolean) {
    return parseDaemon(await this.rpcJson(machineId, "get-daemon-version", { refresh }, refresh ? 30_000 : 15_000));
  }

  async updateDaemon(machineId: string) {
    return parseDaemon(await this.rpcJson(machineId, "update-daemon", {}, 20_000));
  }

  // Providers a machine's agents may spawn child sessions on (sharedProviders.ts).
  async sharedProviders(machineId: string) {
    return parseSharedProviders(await this.rpcJson(machineId, "session-providers-list", {}, 15_000));
  }

  async shareProvider(machineId: string, provider: ProviderCopy) {
    return parseSharedProviders(await this.rpcJson(machineId, "session-provider-share", { provider }, 15_000));
  }

  async unshareProvider(machineId: string, id: string) {
    return parseSharedProviders(await this.rpcJson(machineId, "session-provider-unshare", { id }, 15_000));
  }

  /** Call after editing or deleting profile `id` in the settings. */
  async refreshSharedProvider(settings: AccountSettings, id: string): Promise<void> {
    const machines = await this.qc.ensureQueryData({ queryKey: machinesKey, queryFn: ({ signal }) => this.fetchMachines(signal) });
    const online = machines.filter((m) => m.active).map((m) => m.id);
    await refreshCopies(this, online, settings, id).finally(() => this.qc.invalidateQueries({ queryKey: ["shared-providers"] }));
  }

  // Volumes of stopped Kubernetes sessions (workspaces.ts).
  async workspaces(machineId: string) {
    return parseWorkspaces(await this.rpcJson(machineId, "session-workspaces-list", {}, 60_000));
  }

  async deleteWorkspace(machineId: string, sessionId: string, claim: string): Promise<void> {
    checkWorkspaceDeleted(await this.rpcJson(machineId, "session-workspace-delete", { sessionId, claim }, 45_000));
  }

  // Agent sign-ins run by the daemon (agentAuth.ts).
  async agentAuthStatus(agent: AuthAgent, machineId: string, flowId = "") {
    return parseAuthStatus(await this.rpcJson(machineId, `${agent}-auth-status`, { flowId }, 15_000));
  }

  async agentAuthBegin(agent: AuthAgent, machineId: string) {
    return parseAuthBegin(agent, await this.rpcJson(machineId, `${agent}-auth-begin`, { force: true }, 30_000));
  }

  /** Pasted-code flows only. Waits up to ~20 s for the exchange; a slower one
   * reports "completing" and is polled through agentAuthStatus. */
  async agentAuthComplete(agent: AuthAgent, machineId: string, flowId: string, code: string) {
    return parseAuthStatus(await this.rpcJson(machineId, `${agent}-auth-complete`, { flowId, authResponse: code }, 30_000));
  }

  async agentAuthCancel(agent: AuthAgent, machineId: string, flowId: string) {
    return parseAuthStatus(await this.rpcJson(machineId, `${agent}-auth-cancel`, { flowId }, 15_000));
  }

  /** Hands the code from an in-chat sign-in card (signIn.ts) to the session's
   * pending login; `method` comes from the request. */
  async submitSignIn(sessionId: string, method: string, code: string): Promise<void> {
    const res = await this.rpcJson(sessionId, method, { code }, 30_000);
    if (res && typeof res === "object" && "error" in res && typeof res.error === "string" && res.error) throw new RpcError(res.error);
  }

  /** Answers a private-input card (secretInput.ts); null declines. An agent
   * whose turn ended while it waited is messaged; `nudged` is false when that
   * failed, though the command runs regardless. */
  async answerSecretRequest(sessionId: string, id: string, secrets: Record<string, string> | null): Promise<{ nudged: boolean }> {
    const res = await this.rpcJson(sessionId, SECRET_RESPOND_METHOD, secrets ? { id, approved: true, secrets } : { id, approved: false }, 30_000);
    if (parseSecretResponse(res).waiting || !secrets) return { nudged: true };
    return this.sendText({ id: sessionId }, secretNudge(id)).then(
      () => ({ nudged: true }),
      () => ({ nudged: false }),
    );
  }

  abort(sessionId: string) {
    return this.rpc(sessionId, "abort", (p) => [p.AbortRequestSchema, p.AbortResponseSchema], { reason: "" });
  }

  /** `updatedInput` replaces the tool input on approval; AskUserQuestion
   * carries the user's picks there as `answers`. */
  answerPermission(sessionId: string, id: string, approved: boolean, decision?: "approved" | "approved_for_session" | "abort", updatedInput?: JsonObject) {
    return this.rpc(sessionId, "permission", (p) => [p.PermissionRequestSchema, p.PermissionResponseSchema], {
      id,
      approved,
      decision: decision ?? "",
      ...(updatedInput ? { updatedInput } : {}),
    });
  }

  // Session files (src/lib/sync/files.ts). Paths are absolute.
  async listDirectory(sessionId: string, path: string): Promise<FileEntry[]> {
    const res = await this.rpc(sessionId, "listDirectory", (p) => [p.ListDirectoryRequestSchema, p.ListDirectoryResponseSchema], { path });
    return res.entries.map((e) => ({ name: e.name, type: fileType(e.type), size: Number(e.size), modified: Number(e.modified) }));
  }

  readFile(sessionId: string, path: string) {
    return this.rpc(sessionId, "readFile", (p) => [p.ReadFileRequestSchema, p.ReadFileResponseSchema], { path }, 60_000);
  }

  /** `mustBeNew` fails instead of overwriting an existing file. */
  writeFile(sessionId: string, path: string, content: string, mustBeNew: boolean) {
    return this.rpc(sessionId, "writeFile", (p) => [p.WriteFileRequestSchema, p.WriteFileResponseSchema], { path, content, ...(mustBeNew ? { expectedHash: "" } : {}) }, 60_000);
  }

  bash(sessionId: string, command: string, stdin: string, cwd?: string) {
    return this.rpc(sessionId, "bash", (p) => [p.BashRequestSchema, p.BashResponseSchema], { command, stdin, cwd, timeout: 60_000 }, 90_000, true);
  }

  /** Only a running session can take files, and only a message wakes a paused one. */
  private async storeImages(sessionId: string, images: readonly ImageData[]): Promise<string[]> {
    if (!this.findSession(sessionId)?.active && !this.spawning.get().has(sessionId)) {
      throw new Error("These images need a running session. Send a text message to wake it, then retry.");
    }
    return storeImages((c, stdin) => this.bash(sessionId, c, stdin), images);
  }

  /** Default branch, branches and (with `ref`) whether `ref` resolves, via
   * the daemon-held GitHub token. Old daemons without the RPC read as
   * unavailable. */
  async repoBranches(machineId: string, repoUrl: string, ref?: string): Promise<RepoBranches> {
    try {
      return parseRepoBranchesReply(await this.rpcJson(machineId, "repo-branches", ref ? { repoUrl, ref } : { repoUrl }, 20_000));
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "branch lookup failed", unavailable: true, notFound: false };
    }
  }

  async spawn(o: SpawnOptions) {
    const sessionId = newSessionId();
    const call = this.rpc(
      o.machineId,
      "spawn-happy-session",
      (p) => [p.SpawnHappySessionRequestSchema, p.SpawnHappySessionResponseSchema],
      buildSpawnRequest(o, sessionId),
      180_000,
    );
    let res;
    try {
      res = await call;
    } catch (e) {
      // Slow (e.g. Kubernetes) spawns can outlive the RPC: look
      // for the session we asked for before reporting failure.
      if (!(e instanceof Error && /timeout|timed out/i.test(e.message))) throw e;
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const found = await this.api.getSession(sessionId).catch(() => null);
        if (found) {
          void this.refreshList();
          return sessionId;
        }
      }
      throw e;
    }
    if (res.type === "error") throw new RpcError(res.errorMessage || "spawn failed");
    if (res.type === "requestToApproveDirectoryCreation") throw new RpcError(`${res.directory || o.directory} does not exist on that machine`);
    if (res.type !== "success") throw new RpcError(`unexpected spawn result: ${res.type}`);
    const id = res.sessionId || sessionId;
    this.watchSpawn(id, o.backend === "kubernetes");
    return id;
  }

  /** Marks `id` as starting until the session list has it, polling the row
   * in case the `new-session` update is missed. Gives up after SPAWN_WAIT_MS
   * (the chat then reads "not found"). */
  private watchSpawn(id: string, kubernetes: boolean): void {
    const startedAt = Date.now();
    this.spawning.update((m) => new Map(m).set(id, { startedAt, kubernetes }));
    void this.refreshList();
    const poll = async () => {
      while (this.spawning.get().has(id)) {
        if (Date.now() - startedAt > SPAWN_WAIT_MS) return this.settleSpawns([id]);
        await new Promise((r) => setTimeout(r, 2000));
        const row = await this.api.getSession(id).catch(() => null);
        if (row) {
          // List the row we just read: a refresh can be coalesced into a
          // listing that predates it, and settling before the list has the
          // row made the chat read "Session not found".
          await this.showRow(row).catch(() => undefined);
          void this.refreshList(0);
          if (this.qc.getQueryData<SessionItem[]>(sessionsKey)?.some((s) => s.id === id)) return this.settleSpawns([id]);
        }
      }
    };
    void poll();
  }

  private settleSpawns(ids: readonly string[]): void {
    const cur = this.spawning.get();
    if (!ids.some((id) => cur.has(id))) return;
    const next = new Map(cur);
    for (const id of ids) next.delete(id);
    this.spawning.set(next);
  }

  /** Restarts a session on another provider profile. One spawn-happy-session
   * with `isRestore` for the same session id: the daemon stops the incumbent
   * (or switches in place in its Pod) and the agent resumes its transcript.
   * No separate stop-session, which would race the replacement. */
  async switchProvider(session: SessionItem, provider: ProviderSpawn): Promise<void> {
    const machineId = session.meta.machineId;
    if (!machineId) throw new RpcError("this session has no machine to restart it on");
    // Also loads the machine cipher the RPC is encrypted with.
    const machines = await this.qc.ensureQueryData({ queryKey: machinesKey, queryFn: ({ signal }) => this.fetchMachines(signal) });
    const machine = machines.find((m) => m.id === machineId);
    const res = await this.rpc(
      machineId,
      "spawn-happy-session",
      (p) => [p.SpawnHappySessionRequestSchema, p.SpawnHappySessionResponseSchema],
      buildProviderSwitchRequest(session, machine?.meta, provider),
      180_000,
    );
    if (res.type === "error") throw new RpcError(res.errorMessage || "switch failed");
    if (res.type !== "success") throw new RpcError(`unexpected spawn result: ${res.type}`);
    if (res.sessionId && res.sessionId !== session.id) throw new RpcError("the daemon restarted a different session");
    void this.refreshList();
  }

  stopSession(machineId: string, sessionId: string) {
    return this.rpc(machineId, "stop-session", (p) => [p.StopSessionRequestSchema, p.StopSessionResponseSchema], { sessionId });
  }

  /** Archiving a live session stops its process first (else the next
   * heartbeat reopens it). A 404 on archive means it is already gone. */
  async archive(session: SessionItem): Promise<void> {
    const machineId = session.meta.machineId;
    if (session.active && machineId) {
      await this.stopSession(machineId, session.id).catch(() => undefined);
    }
    try {
      await this.api.archiveSession(session.id, true);
    } catch (e) {
      if (!(e instanceof Error && "status" in e && e.status === 404)) throw e;
    }
    this.patchSession(session.id, (s) => ({ ...s, archived: true, active: false }));
  }

  // ---- session management (sidebar / chat header actions) -------------------

  async unarchive(session: SessionItem): Promise<void> {
    await this.api.archiveSession(session.id, false);
    this.patchSession(session.id, (s) => ({ ...s, archived: false }));
  }

  /** Deleting never waits on the daemon: a live process gets a best-effort,
   * un-awaited stop, and a 404 means the row is already gone. */
  async deleteSession(session: SessionItem): Promise<void> {
    const machineId = session.meta.machineId;
    if (session.active && !session.archived && machineId) void this.stopSession(machineId, session.id).catch(() => undefined);
    try {
      await this.api.deleteSession(session.id);
    } catch (e) {
      if (!(e instanceof Error && "status" in e && e.status === 404)) throw e;
    }
    this.forgetRow(session.id);
    const filed = this.folders.state.get().doc;
    if (filed.sessions[session.id] || Object.values(filed.folders).some((f) => f.anchor === session.id)) {
      void this.folders.update((d) => forgetSession(d, session.id)).catch(() => undefined);
    }
  }

  /** "Continue after restart" (startupResume.ts): the daemon owning the
   * session rewrites its metadata; the socket update follows. */
  async setStartupResume(machineId: string, sessionId: string, enabled: boolean, message: string): Promise<void> {
    const r = parseSessionOptionReply(await this.rpcJson(machineId, "session-startup-resume-set", { sessionId, enabled, message }, 20_000));
    const version = r.metadataVersion;
    this.patchSession(sessionId, (s) =>
      version !== undefined && version < s.metadataVersion
        ? s
        : { ...s, meta: { ...s.meta, resumeOnDaemonStart: enabled || undefined, resumeOnDaemonStartMessage: enabled ? r.message : undefined } },
    );
  }

  /** "Continue when the usage limit resets" (limitResume.ts), written by the daemon like the above. */
  async setLimitResume(machineId: string, sessionId: string, enabled: boolean): Promise<void> {
    const { metadataVersion } = parseSessionOptionReply(await this.rpcJson(machineId, "session-limit-resume-set", { sessionId, enabled }, 20_000));
    this.patchSession(sessionId, (s) =>
      metadataVersion !== undefined && metadataVersion < s.metadataVersion ? s : { ...s, meta: { ...s.meta, continueOnLimitReset: enabled || undefined } },
    );
  }

  /** Sets `name` and `summary` (titles prefer the summary) on the full
   * decrypted metadata, so fields this client does not model survive.
   * Retries version mismatches against a fresh read. */
  async rename(sessionId: string, name: string): Promise<void> {
    const text = name.trim();
    if (!text) throw new Error("name is empty");
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.api.getSession(sessionId);
      const c = await this.cipherFor(row.id, row.dataEncryptionKey);
      const raw: unknown = await c.decrypt(row.metadata);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("session metadata is unreadable");
      const next = { ...(raw as Record<string, unknown>), name: text, summary: { text, updatedAt: Date.now() } };
      const res = await this.api.updateSessionMetadata(sessionId, await c.encrypt(next), row.metadataVersion);
      if (res.result === "success") {
        const meta = sessionMetadata.parse(next);
        const version = res.version ?? row.metadataVersion + 1;
        this.patchSession(sessionId, (s) => (version >= s.metadataVersion ? { ...s, meta, metadataVersion: version } : s));
        return;
      }
      if (res.result !== "version-mismatch") throw new Error(`rename failed: ${res.result}`);
    }
    throw new Error("session metadata kept changing; try again");
  }
}
