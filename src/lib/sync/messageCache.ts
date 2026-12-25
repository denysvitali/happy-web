// The newest messages of recently opened chats, as the server's ciphertext
// rows (never decrypted), so that a chat opens with what it last showed and
// asks only for what came after. ChatStore checks the copy against the server
// each time. It shares the session list's "cache" store: no new schema, and
// "Forget this device" deletes it with the credentials, in older builds too.
import { z } from "zod/mini";
import { messageRow, type MessageRow } from "../api/schemas";
import { loadCredentials, tx } from "../auth/storage";

/** Every message with a seq in (after, through], in order. */
export interface CachedChat {
  after: number;
  through: number;
  rows: MessageRow[];
}

const INDEX = "chats";
const CHAT = "chat";
const MAX_BYTES = 40 * 1024 * 1024;
/** Opening a chat never waits longer than this for a wedged IndexedDB. */
const LOAD_MS = 500;

/** Whose chats these are, and size and last save of each, so eviction never reads the rows. */
const index = z.object({ owner: z.string(), uses: z.record(z.string(), z.object({ size: z.number(), at: z.number() })) });
type Index = z.infer<typeof index>;
const cachedChat = z.object({ after: z.number(), through: z.number(), rows: z.array(messageRow) });

const allChats = () => IDBKeyRange.bound([CHAT], [CHAT, []]);

export class MessageCache {
  private stopped = false;
  /** Chats saved as of the last look, so that opening any other waits for nothing. */
  private saved: Promise<Set<string>> | undefined;

  /** `owner` ties the cache to one server + account; anything else reads as empty. */
  constructor(private readonly owner: string) {}

  /** Reads the index; early, for at startup the disk is soon busy with the session list. */
  start(): Promise<Set<string>> {
    return (this.saved ??= tx("cache", "readonly", (s) => s.get(INDEX) as IDBRequest<unknown>).then(
      (raw) => {
        const h = index.safeParse(raw);
        return new Set(h.success && h.data.owner === this.owner ? Object.keys(h.data.uses) : []);
      },
      () => new Set<string>(),
    ));
  }

  /** Reads and writes nothing more: another account or none may own the store next. */
  stop(): void {
    this.stopped = true;
  }

  /** Edits the index, and with it the chats, in one transaction. */
  private edit(fn: (s: IDBObjectStore, uses: Index["uses"]) => void): Promise<unknown> {
    return tx("cache", "readwrite", (s) => {
      const req = s.get(INDEX) as IDBRequest<unknown>;
      req.onsuccess = () => {
        const cur = index.safeParse(req.result);
        const mine = cur.success && cur.data.owner === this.owner;
        if (!mine) s.delete(allChats());
        const uses = mine ? cur.data.uses : {};
        fn(s, uses);
        s.put({ owner: this.owner, uses } satisfies Index, INDEX);
      };
      return req;
    });
  }

  /** Null when there is no usable copy. Never throws. */
  async load(id: string): Promise<CachedChat | null> {
    if (this.stopped) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), LOAD_MS)));
    return Promise.race([this.read(id).catch(() => null), late]).finally(() => clearTimeout(timer));
  }

  private async read(id: string): Promise<CachedChat | null> {
    if (!(await this.start()).has(id)) return null;
    let head: IDBRequest<unknown> | undefined;
    const raw = await tx("cache", "readonly", (s) => {
      head = s.get(INDEX) as IDBRequest<unknown>;
      return s.get([CHAT, id]) as IDBRequest<unknown>;
    });
    const h = index.safeParse(head?.result);
    const chat = cachedChat.safeParse(raw);
    return h.success && h.data.owner === this.owner && chat.success && chat.data.rows.length ? chat.data : null;
  }

  /** Best effort: a browser without storage only re-downloads. */
  async save(id: string, chat: CachedChat, max = MAX_BYTES): Promise<void> {
    try {
      // A tab that outlived "Forget this device" must not bring the chat back.
      if (!(await loadCredentials()) || this.stopped) return;
      const size = chat.rows.reduce((n, r) => n + r.content.length, 0);
      await this.edit((s, uses) => {
        s.put(chat, [CHAT, id]);
        uses[id] = { size, at: Date.now() };
        let total = Object.values(uses).reduce((n, u) => n + u.size, 0);
        for (const [old, u] of Object.entries(uses).sort((a, b) => a[1].at - b[1].at)) {
          if (total <= max) break;
          if (old === id) continue;
          s.delete([CHAT, old]);
          delete uses[old];
          total -= u.size;
        }
      });
      (await this.start()).add(id);
    } catch {
      /* full or unavailable */
    }
  }

  /** Drops the chats of sessions `keep` does not know (deleted ones). */
  async prune(keep: (id: string) => boolean): Promise<void> {
    if (this.stopped) return;
    try {
      const h = index.safeParse(await tx("cache", "readonly", (s) => s.get(INDEX) as IDBRequest<unknown>));
      if (!h.success || Object.keys(h.data.uses).every(keep)) return;
      await this.edit((s, uses) => {
        for (const id of Object.keys(uses)) {
          if (keep(id)) continue;
          s.delete([CHAT, id]);
          delete uses[id];
        }
      });
    } catch {
      /* unavailable */
    }
  }
}
