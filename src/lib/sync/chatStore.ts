// Live chat for one open session: tail load, forward catch-up from the last
// seen seq, socket messages, previews and sends. All loads are serialized so
// overlapping triggers (reconnect + gap + send) coalesce.
import { MAX_MESSAGE_CONTENT, withImageFiles, type ImageData } from "./imageNotes";
import type { ApiClient } from "../api/client";
import type { MessageRow } from "../api/schemas";
import type { Cipher } from "../crypto/cipher";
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
import { tracer, type SpanContext } from "../trace/tracer";

/** Initial window and "Load earlier" step, in messages. */
const PAGE = 200;
/** Newest messages fetched first on open. */
const TAIL = 30;
/** Older messages prepended per backfill step after the tail landed. */
const CHUNK = 50;

export interface ChatMeta {
  loading: boolean;
  error?: string | undefined;
  /** Lowest seq searched, even across empty ranges. Values > 1 allow paging back. */
  firstSeq: number;
}

/** Newest main-thread context usage reported in this chat, and its seq. */
export type ContextSnapshot = ContextUsage & { seq: number };

/** An attached image: an Anthropic base64 `image` block. */
export type OutgoingImage = ImageData;

/** The decrypted user record `send()` writes. Plain text keeps the legacy
 * single-block shape (the daemon special-cases it for slash commands); with
 * images the content becomes a block array the daemon forwards verbatim to
 * the agent (as happy_flutter sends it). `blobs` names the images that were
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
  readonly viewer = new ChatViewer();
  readonly meta = new Store<ChatMeta>({ loading: true, firstSeq: 0 });
  /** Derived from raw records so it does not depend on normalize/chat. */
  readonly context = new Store<ContextSnapshot | null>(null);
  /** Context windows Claude reported per model (`result.modelUsage`). */
  readonly windows = new Store<Record<string, number>>({});
  private chain: Promise<void> = Promise.resolve();
  private live: Promise<void> = Promise.resolve();
  private loaded = false;
  /** Oldest after_seq of the initial window; undefined until open(). */
  private start: number | undefined;
  /** Where open()'s forward fill begins (newest TAIL messages). */
  private tail = 0;
  /** Highest seq covered by a fetch or consecutive socket rows. A socket
   * jump can put state.maxSeq ahead of this until the missing page lands. */
  private forward = 0;
  private gapQueued = false;
  private texts = new Map<string, { text: string; opts: SendOptions | undefined; images: readonly OutgoingImage[] }>();

  constructor(
    readonly sessionId: string,
    private readonly api: ApiClient,
    private readonly cipher: Cipher,
    /** Writes images into the session, returning their paths. */
    private readonly storeImages: (images: readonly OutgoingImage[]) => Promise<string[]>,
    private readonly compact?: CompactWire,
  ) {}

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
  private async pageForward(traceParent?: SpanContext): Promise<number> {
    let total = 0;
    for (;;) {
      const after = this.forward;
      const res = await this.api.getMessages(this.sessionId, after, PAGE, undefined, traceParent);
      const last = res.messages.at(-1);
      if (res.hasMore && (!last || last.seq <= after)) throw new Error("Message history did not advance");
      total += res.messages.length;
      this.apply(await this.decryptRows(res.messages));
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
      if (gapOnly) {
        this.gapQueued = false;
        if (this.forward >= this.state.get().maxSeq) return Promise.resolve();
      }
      return tracer.withSpan(name, { attributes: { "happy.component": "chat", "happy.session.id": this.sessionId } }, async (span) => {
        span.setAttribute("happy.chat.after_seq", this.forward);
        const count = await this.pageForward(span.context);
        span.setAttribute("happy.messages.count", count);
        if (!this.loaded) {
          this.loaded = true;
          const older = this.tail > (this.start ?? 0);
          this.meta.set({ loading: older, firstSeq: this.tail + 1 });
          if (older) void this.backfill();
        } else if (this.meta.get().error) {
          // A backfill that failed left a hole at the top: resume it.
          const { loading, firstSeq } = this.meta.get();
          const resume = !loading && firstSeq - 1 > (this.start ?? 0);
          this.meta.update((m) => ({ ...m, loading: loading || resume, error: undefined }));
          if (resume) void this.backfill();
        }
      });
    });
  }

  /** Initial load, newest first: the last TAIL messages render as soon as they
   * land, then backfill() prepends older ones down to PAGE in CHUNK steps. */
  open(lastSeq: number | undefined): Promise<void> {
    const last = lastSeq ?? 0;
    this.start = Math.max(0, last - PAGE);
    this.tail = Math.max(0, last - TAIL);
    this.forward = this.tail;
    return this.fill("chat.open");
  }

  /** One CHUNK of the initial window per serialized step, so catch-ups and
   * sends interleave with it. A failure stops it until the next catch-up or
   * "Load earlier". */
  private backfill(): Promise<void> {
    return this.serial(async () => {
      const first = this.meta.get().firstSeq;
      const start = this.start ?? 0;
      try {
        if (first - 1 > start) await this.prepend(Math.max(start, first - 1 - CHUNK), first);
      } catch (e) {
        this.meta.update((m) => ({ ...m, loading: false }));
        throw e;
      }
      const more = this.meta.get().firstSeq - 1 > start;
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
      const res = await this.api.getMessages(this.sessionId, after, before - 1 - after);
      rows.push(...res.messages.filter((m) => m.seq < before));
      const last = res.messages.at(-1);
      if (!res.hasMore) break;
      if (!last || last.seq <= after) throw new Error("Message history did not advance");
      after = last.seq;
    }
    this.apply(await this.decryptRows(rows));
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
    return this.fill("chat.catch_up");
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
      if (row.seq === this.forward + 1) this.forward = row.seq;
      else if (row.seq > this.forward && !this.gapQueued) {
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
          const compact = this.compact?.enabled() ?? false;
          const blobs = compact && images.length ? await this.compact!.upload(images) : [];
          let content = await this.cipher.encrypt(userRecord(text, opts, images, blobs), compact);
          if (content.length > MAX_MESSAGE_CONTENT && images.length) {
            content = await this.cipher.encrypt(userRecord(withImageFiles(text, await this.storeImages(images)), opts), compact);
          }
          if (content.length > MAX_MESSAGE_CONTENT) throw new Error("This message is too long to send");
          await this.api.sendMessage(this.sessionId, content, localId, span.context);
        },
      );
      this.texts.delete(localId);
      // The socket usually delivers the row; catch up in case it does not.
      setTimeout(() => void this.catchUp(), 1500);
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
