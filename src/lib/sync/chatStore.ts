// Live chat for one open session: tail load, forward catch-up from the last
// seen seq, socket messages, previews and sends. All loads are serialized so
// overlapping triggers (reconnect + gap + send) coalesce.
import { MAX_MESSAGE_CONTENT, withImageFiles, type ImageData } from "./imageNotes";
import type { ApiClient } from "../api/client";
import type { MessageRow } from "../api/schemas";
import type { Cipher } from "../crypto/cipher";
import type { CachedChat } from "./messageCache";
import {
  acpPreviewId,
  addMessages,
  addPending,
  addPreview,
  extendPreview,
  ChatViewer,
  clearPreviews,
  emptyChat,
  failPending,
  type ChatMessage,
  type ChatState,
} from "./chat";
import type { SendOptions } from "./models";
import { normalizeRecord } from "./normalize";
import { Store } from "./store";
import { contextUsageOf, reportedWindowsOf, type ContextUsage } from "./usage";
import { tracer, type Span, type SpanContext } from "../trace/tracer";

/** Initial window and "Load earlier" step, in messages. */
const PAGE = 200;
/** Newest messages fetched first on open. */
const TAIL = 16;
// Soft limit for speculative older history. A single row can exceed it.
// Explicit history requests and forward gap repair always run to completion.
const AUTO_HISTORY_BYTES = 64 * 1024;
const SLOW_PAGE_MS = 450;
/** Older messages prepended per backfill step after the tail landed. */
const CHUNK = 50;
/** A saved copy further behind than this is not used: reading the gap in order
 * would show the newest messages later than starting from them. */
const MAX_GAP = 100;
/** Ciphertext kept per chat for the saved copy, on top of its PAGE newest rows. */
const SAVED_BYTES = 1024 * 1024;

export interface ChatMeta {
  loading: boolean;
  error?: string | undefined;
  /** Lowest seq searched, even across empty ranges. Values > 1 allow paging back. */
  firstSeq: number;
  /** What shows is a saved copy the server has not confirmed yet. */
  unconfirmed?: boolean | undefined;
}

/** Newest main-thread context usage reported in this chat, and its seq. */
export type ContextSnapshot = ContextUsage & { seq: number };

/** An attached image: an Anthropic base64 `image` block. */
export type OutgoingImage = ImageData;

/** The decrypted user record `send()` writes. Plain text keeps the legacy
 * single-block shape (the daemon special-cases it for slash commands); with
 * images the content becomes a block array the daemon forwards verbatim to
 * the agent. `blobs` names the images that were
 * stored apart, by index. */
export function userRecord(text: string, opts?: SendOptions, images: readonly OutgoingImage[] = [], blobs: readonly (string | undefined)[] = []) {
  const meta: Record<string, unknown> = { sentFrom: "web" };
  if (opts) {
    meta.permissionMode = opts.permissionMode;
    meta.model = opts.model;
    meta.fallbackModel = null;
    if (opts.codexCyberAccessProgram) meta.codexCyberAccessProgram = opts.codexCyberAccessProgram;
    if (opts.reasoningEffort) meta.reasoning_effort = opts.reasoningEffort;
  }
  if (images.length === 0) return { role: "user", content: { type: "text", text }, meta };
  const content: object[] = text.trim() ? [{ type: "text", text }] : [];
  for (const [i, { mime, data }] of images.entries()) {
    const url = blobs[i];
    content.push({ type: "image", source: url ? { type: "happy-blob", media_type: mime, url } : { type: "base64", media_type: mime, data } });
  }
  return { role: "user", content, meta };
}

/** What an agent that reads the compact formats allows (happy-cli-go
 * docs/operations/compact-wire.md). */
export interface CompactWire {
  /** Asked per message: a restarted agent may be newer, or older. */
  enabled(): boolean;
  /** Stores images apart; undefined for each that has to go inline. */
  upload(images: readonly OutgoingImage[]): Promise<(string | undefined)[]>;
}

export class ChatStore {
  readonly state = new Store<ChatState>(emptyChat);
  /** Folds `state` for whoever shows this chat; a chat kept loaded reopens at once. */
  readonly viewer: ChatViewer;
  readonly meta = new Store<ChatMeta>({ loading: true, firstSeq: 0 });
  /** Derived from raw records so it does not depend on normalize/chat. */
  readonly context = new Store<ContextSnapshot | null>(null);
  /** Context windows Claude reported per model (`result.modelUsage`). */
  readonly windows = new Store<Record<string, number>>({});
  private chain: Promise<void> = Promise.resolve();
  private live: Promise<void> = Promise.resolve();
  private loaded = false;
  private viewing = true;
  private tailSize = TAIL;
  private conserve = false;

  /** Oldest after_seq of the initial window; undefined until open(). */
  private start: number | undefined;
  /** Where open()'s forward fill begins (newest TAIL messages). */
  private tail = 0;
  /** The newest seq known when the chat opened. */
  private last = 0;
  /** Highest seq covered by a fetch or consecutive socket rows. A socket
   * jump can put state.maxSeq ahead of this until the missing page lands. */
  private forward = 0;
  private gapQueued = false;
  private queuedCatchUp: Promise<void> | undefined;
  /** Newest row of the saved copy, until the server has confirmed it. */
  private unchecked: MessageRow | undefined;
  /** Ciphertext of the newest rows, for the next saved copy; `sealedAfter` is
   * the newest seq dropped from it. */
  private sealed = new Map<number, MessageRow>();
  private sealedAfter = 0;
  /** `through` of the copy on disk. */
  private savedThrough = -1;
  /** A read that runs ahead of the socket (`readAhead`). */
  private ahead: AbortController | undefined;
  // Turns without a preview (older agents, steering, closed tabs) never
  // produce a latency sample. Bound outstanding correlations per chat.
  private readonly previewWaits = new Map<string, Span>();
  private texts = new Map<string, { text: string; opts: SendOptions | undefined; images: readonly OutgoingImage[] }>();

  constructor(
    readonly sessionId: string,
    private readonly api: ApiClient,
    private readonly cipher: Cipher,
    /** Writes images into the session, returning their paths. */
    private readonly storeImages: (images: readonly OutgoingImage[]) => Promise<string[]>,
    private readonly compact?: CompactWire,
    /** The copy of this chat saved by an earlier visit. */
    private readonly saved?: () => Promise<CachedChat | null>,
    flavor?: string,
  ) {
    this.viewer = new ChatViewer("chat", flavor);
  }

  setViewing(viewing: boolean): void {
    this.viewing = viewing;
    if (!viewing) this.ahead?.abort();
  }

  /** Never let older history compete with a slow foreground read. Keep
   * looking across empty ranges (e.g. pruned messages). */
  private backfillSize(first: number): number {
    const remaining = first - 1 - (this.start ?? 0);
    if (!this.viewing || remaining <= 0) return 0;
    const chunk = Math.min(remaining, CHUNK);
    if (!this.sealed.size) return chunk;
    if (!this.state.get().messages.some((m) => m.norm.items.some((i) => i.kind !== "ready"))) return Math.min(chunk, TAIL);
    if (this.conserve) return 0;
    let bytes = 0;
    for (const row of this.sealed.values()) bytes += row.content.length;
    if (bytes >= AUTO_HISTORY_BYTES) return 0;
    // Avoid an extra round trip for a handful of rows.
    const estimate = Math.floor((AUTO_HISTORY_BYTES - bytes) * this.sealed.size / Math.max(1, bytes));
    return estimate < Math.min(8, chunk) ? 0 : Math.min(chunk, estimate);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn, fn).catch((e: unknown) => {
      this.meta.update((m) => ({ ...m, error: e instanceof Error ? e.message : "load failed" }));
    });
    return this.chain;
  }

  private async decryptRows(rows: MessageRow[]): Promise<ChatMessage[]> {
    return Promise.all(
      rows.map(async (r) => {
        let norm;
        try {
          const rec: unknown = await this.cipher.decrypt(r.content);
          this.noteContext(rec, r.seq);
          norm = normalizeRecord(rec);
        } catch {
          norm = { role: "agent" as const, items: [{ kind: "unknown" as const, type: "undecryptable" }] };
        }
        return { id: r.id, seq: r.seq, localId: r.localId ?? undefined, createdAt: r.createdAt, norm };
      }),
    );
  }

  private seal(rows: readonly MessageRow[]): void {
    for (const r of rows) if (r.seq > this.sealedAfter) this.sealed.set(r.seq, r);
    if (this.sealed.size <= 2 * PAGE) return;
    const seqs = [...this.sealed.keys()].sort((a, b) => a - b);
    for (const seq of seqs.slice(0, -PAGE)) {
      this.sealed.delete(seq);
      this.sealedAfter = seq;
    }
  }

  /** What to save of this chat: its newest rows without a hole, as ciphertext.
   * Null when that is on disk already or not known yet. */
  snapshot(): CachedChat | null {
    const through = this.forward;
    if (!this.loaded || this.unchecked || through === this.savedThrough) return null;
    let after = Math.max(this.sealedAfter, this.meta.get().firstSeq - 1);
    const rows: MessageRow[] = [];
    let bytes = 0;
    for (const seq of [...this.sealed.keys()].filter((q) => q > after && q <= through).sort((a, b) => b - a)) {
      const r = this.sealed.get(seq)!;
      bytes += r.content.length;
      if (rows.length === PAGE || bytes > SAVED_BYTES) {
        after = seq;
        break;
      }
      rows.push(r);
    }
    if (!rows.length) return null;
    this.savedThrough = through;
    return { after, through, rows: rows.reverse() };
  }

  /** Shows the saved copy, if it is recent enough; `fill` then reads on from it. */
  private async restore(last: number): Promise<void> {
    const c = await this.saved?.().catch(() => null);
    if (!c?.rows.length || c.through + (this.conserve ? this.tailSize : MAX_GAP) < last) return;
    const msgs = await this.decryptRows(c.rows);
    this.seal(c.rows);
    this.tail = c.after;
    this.forward = this.savedThrough = c.through;
    this.unchecked = c.rows.at(-1);
    this.apply(msgs);
    this.meta.set({ loading: true, firstSeq: c.after + 1, unconfirmed: true });
  }

  /** The server has another history than the saved copy: back to an empty chat,
   * keeping what the socket brought and what is being sent. */
  private discardSaved(): void {
    const through = this.forward;
    this.unchecked = undefined;
    this.sealed = new Map([...this.sealed].filter(([seq]) => seq > through));
    this.savedThrough = -1;
    this.context.set(null);
    this.forward = this.tail = Math.max(0, this.last - this.tailSize);
    this.meta.set({ loading: true, firstSeq: 0 });
    this.state.update((s) => addMessages({ ...emptyChat, pending: s.pending, previews: s.previews }, s.messages.filter((m) => m.seq > through)));
  }

  private noteContext(rec: unknown, seq: number): void {
    const w = reportedWindowsOf(rec);
    if (w) this.windows.update((cur) => ({ ...cur, ...w }));
    if (seq <= (this.context.get()?.seq ?? -1)) return;
    const u = contextUsageOf(rec);
    if (u) this.context.set({ ...u, seq });
  }

  private apply(msgs: ChatMessage[]): void {
    if (!msgs.length) return;
    this.state.update((s) => {
      let next = addMessages(s, msgs);
      if (msgs.some((m) => m.norm.items.some((i) => i.kind === "ready"))) next = clearPreviews(next);
      return next;
    });
  }

  /** Pages forward from the covered cursor, applying each page as it lands: pages are
   * byte-capped, so a long history streams in instead of arriving as one
   * multi-MB response. */
  private async pageForward(traceParent?: SpanContext, signal?: AbortSignal): Promise<number> {
    let total = 0;
    for (;;) {
      // The first read after a restore overlaps the saved copy by one row.
      const check = this.unchecked;
      const after = check ? check.seq - 1 : this.forward;
      const began = Date.now();
      const res = await this.api.getMessages(this.sessionId, after, PAGE, signal, traceParent, "high");
      if (Date.now() - began >= SLOW_PAGE_MS) this.conserve = true;
      if (check) {
        if (res.messages[0]?.id !== check.id) {
          this.discardSaved();
          continue;
        }
        this.unchecked = undefined;
        res.messages.shift();
      }
      const last = res.messages.at(-1);
      if (res.hasMore && !check && (!last || last.seq <= after)) throw new Error("Message history did not advance");
      total += res.messages.length;
      this.apply(await this.decryptRows(res.messages));
      this.seal(res.messages);
      // Consecutive socket messages may have arrived during this request.
      if (last) this.forward = Math.max(this.forward, last.seq);
      if (!res.hasMore) return total;
    }
  }

  /** Forward fill shared by open and catch-up. Until the initial load has
   * succeeded it resumes from what already landed, so a load that failed
   * midway (timeout on a slow link) is retried by the next catch-up instead
   * of leaving the chat dead until it is reopened. */
  private fill(name: string, gapOnly = false): Promise<void> {
    return this.serial(() => {
      // A reconnect during a request still needs a read after that request.
      if (name === "chat.catch_up" && !gapOnly) this.queuedCatchUp = undefined;
      if (gapOnly) {
        this.gapQueued = false;
        if (!this.viewing || this.forward >= this.state.get().maxSeq) return Promise.resolve();
      }
      return tracer.withSpan(name, { attributes: { "happy.component": "chat", "happy.session.id": this.sessionId } }, async (span) => {
        span.setAttributes({ "happy.chat.after_seq": this.forward, "happy.chat.saved": !!this.unchecked });
        const count = await this.pageForward(span.context);
        span.setAttribute("happy.chat.conserve", this.conserve);
        span.setAttribute("happy.messages.count", count);
        if (!this.loaded) {
          this.loaded = true;
          const older = this.backfillSize(this.tail + 1) > 0;
          this.meta.set({ loading: older, firstSeq: this.tail + 1 });
          if (older) void this.backfill();
        } else if (this.meta.get().error) {
          // A backfill that failed left a hole at the top: resume it.
          const { loading, firstSeq } = this.meta.get();
          const resume = !loading && this.backfillSize(firstSeq) > 0;
          this.meta.update((m) => ({ ...m, loading: loading || resume, error: undefined }));
          if (resume) void this.backfill();
        }
      });
    });
  }

  /** Load the newest rows first. Leave older history on demand on slow links. */
  open(lastSeq: number | undefined, constrained = false): Promise<void> {
    this.conserve = constrained;
    this.tailSize = constrained ? 10 : TAIL;
    const last = (this.last = lastSeq ?? 0);
    this.start = Math.max(0, last - PAGE);
    this.tail = Math.max(0, last - this.tailSize);
    this.forward = this.tail;
    if (this.saved) void this.serial(() => this.restore(last));
    return this.fill("chat.open");
  }

  /** One CHUNK of the initial window per serialized step, so catch-ups and
   * sends interleave with it. A failure stops it until the next catch-up or
   * "Load earlier". */
  private backfill(): Promise<void> {
    return this.serial(async () => {
      const first = this.meta.get().firstSeq;
      const size = this.backfillSize(first);
      try {
        if (size) await this.prepend(first - 1 - size, first);
      } catch (e) {
        this.meta.update((m) => ({ ...m, loading: false }));
        throw e;
      }
      const more = this.backfillSize(this.meta.get().firstSeq) > 0;
      if (more) void this.backfill();
      else this.meta.update((m) => ({ ...m, loading: false }));
    });
  }

  /** Fetches seqs in (after, before) — possibly split into several byte-capped
   * pages — and prepends them in one update, so the view's scroll anchor
   * holds. */
  private async prepend(after: number, before: number): Promise<void> {
    const rows: MessageRow[] = [];
    const firstSeq = after + 1;
    while (after < before - 1) {
      const began = Date.now();
      const res = await this.api.getMessages(this.sessionId, after, before - 1 - after, undefined, undefined, "low");
      if (Date.now() - began >= SLOW_PAGE_MS) this.conserve = true;
      rows.push(...res.messages.filter((m) => m.seq < before));
      const last = res.messages.at(-1);
      if (!res.hasMore) break;
      if (!last || last.seq <= after) throw new Error("Message history did not advance");
      after = last.seq;
    }
    this.apply(await this.decryptRows(rows));
    this.seal(rows);
    this.meta.update((m) => ({ ...m, firstSeq, error: undefined }));
  }

  /** "Load earlier": the PAGE messages before the oldest loaded one. */
  loadOlder(): Promise<void> {
    return this.serial(async () => {
      const first = this.meta.get().firstSeq;
      if (first > 1) await this.prepend(Math.max(0, first - 1 - PAGE), first);
    });
  }

  catchUp(): Promise<void> {
    if (this.start === undefined) return this.chain;
    this.ahead?.abort();
    return (this.queuedCatchUp ??= this.fill("chat.catch_up"));
  }

  /** Reads what was missed while the socket is still dialing. Only a head
   * start: `catchUp` must follow once the socket is up, and cuts this short,
   * since a request sent before a phone's network is back may never return. */
  readAhead(): void {
    if (!this.loaded || this.ahead) return;
    const ctrl = (this.ahead = new AbortController());
    void this.serial(async () => {
      try {
        if (!ctrl.signal.aborted) await this.pageForward(undefined, ctrl.signal);
      } catch {
        /* catchUp reads it, and reports what fails */
      } finally {
        this.ahead = undefined;
      }
    });
  }

  /** Applies live packets in the order they arrived, however long each took to
   * open: a delta must follow its snapshot, and a final row its previews. */
  private inOrder<T>(opened: Promise<T>, apply: (v: T) => void): Promise<void> {
    const done = this.live.then(async () => apply(await opened));
    this.live = done.catch(() => undefined);
    return done;
  }

  /** Socket `new-message`; a seq gap triggers an HTTP catch-up. */
  onSocketMessage(row: MessageRow): Promise<void> {
    if (this.start === undefined) return Promise.resolve();
    return this.inOrder(this.decryptRows([row]), (msgs) => {
      this.apply(msgs);
      this.seal([row]);
      if (row.seq === this.forward + 1) this.forward = row.seq;
      else if (this.viewing && row.seq > this.forward && !this.gapQueued) {
        this.gapQueued = true;
        void this.fill("chat.catch_up", true);
      }
    });
  }

  /** Ephemeral `message-stream`: Codex `model-output` and ACP/OpenCode `message`
   * bodies, each the full text so far or (`n`, `delta`) what follows the last one. */
  onStream(message: string): Promise<void> {
    return this.inOrder(this.cipher.decrypt(message).catch(() => undefined), (rec) => this.preview(rec));
  }

  private preview(rec: unknown): void {
    const r = rec as { role?: unknown; content?: { type?: unknown; data?: Record<string, unknown> } } | undefined;
    const d = r?.content?.data;
    if (r?.role !== "agent" || !d) return;
    const ctype = r.content?.type;
    const parent = typeof d.parentToolUseId === "string" ? d.parentToolUseId : undefined;
    const show = (streamId: string, text: unknown) => {
      const n = Number.isSafeInteger(d.n) ? (d.n as number) : undefined;
      const at = Date.now();
      if (typeof text === "string") this.state.update((s) => addPreview(s, { streamId, text, parent, at, n }));
      else if (typeof d.delta === "string" && n !== undefined) this.state.update((s) => extendPreview(s, streamId, n, d.delta as string, at));
    };
    if (ctype === "codex" && d.type === "model-output") {
      if (d.isStreaming !== true || typeof d.streamId !== "string") return;
      if (d.streamId.length < 1 || d.streamId.length > 128) return;
      show(d.streamId, d.fullText);
      if (typeof d.sendTraceId === "string" && this.state.get().previews.has(d.streamId)) {
        const wait = this.previewWaits.get(d.sendTraceId);
        this.previewWaits.delete(d.sendTraceId);
        wait?.end({ "happy.http.visibility": globalThis.document?.visibilityState });
      }
    } else if (ctype === "acp" || ctype === "opencode") {
      if (d.type === "turn-complete") this.state.update(clearPreviews);
      else if (d.type === "message") show(acpPreviewId(parent), d.message);
    }
  }

  /** `opts` carries the model/permission switch on the message meta. */
  async send(text: string, opts?: SendOptions, images: readonly OutgoingImage[] = [], localId: string = crypto.randomUUID()): Promise<void> {
    this.texts.set(localId, { text, opts, images });
    const urls = images.length ? images.map((i) => `data:${i.mime};base64,${i.data}`) : undefined;
    this.state.update((s) => addPending(s, { localId, text, images: urls, createdAt: Date.now() }));
    try {
      await tracer.withSpan(
        "chat.send",
        { attributes: { "happy.component": "chat", "happy.session.id": this.sessionId, "happy.chat.images": images.length } },
        async (span) => {
          const oldest = this.previewWaits.keys().next().value;
          if (this.previewWaits.size >= 16 && oldest) this.previewWaits.delete(oldest);
          this.previewWaits.set(span.context.traceId, tracer.startSpan("chat.send_to_preview", { parent: span.context }));
          const compact = this.compact?.enabled() ?? false;
          const blobs = compact && images.length ? await this.compact!.upload(images) : [];
          const encrypt = (record: ReturnType<typeof userRecord>) => {
            record.meta.traceparent = span.traceparent();
            return this.cipher.encrypt(record, compact);
          };
          let content = await encrypt(userRecord(text, opts, images, blobs));
          if (content.length > MAX_MESSAGE_CONTENT && images.length) {
            content = await encrypt(userRecord(withImageFiles(text, await this.storeImages(images)), opts));
          }
          if (content.length > MAX_MESSAGE_CONTENT) throw new Error("This message is too long to send");
          await this.api.sendMessage(this.sessionId, content, localId, span.context);
        },
      );
      this.texts.delete(localId);
      // The socket usually delivers the row; catch up in case it does not.
      setTimeout(() => {
        if (this.state.get().pending.some((p) => p.localId === localId)) void this.catchUp();
      }, 1500);
    } catch (e) {
      this.state.update((s) => failPending(s, localId));
      throw e;
    }
  }

  /** Retries reuse the localId, so the server deduplicates. */
  retry(localId: string): Promise<void> {
    const t = this.texts.get(localId);
    return t === undefined ? Promise.resolve() : this.send(t.text, t.opts, t.images, localId);
  }
}
