// Composer drafts and sent-message recall. Decrypted text is never
// persisted, so drafts live in memory only: they survive navigating between
// sessions inside one app session, not a reload.
import { createContext } from "react";
import type { Block } from "@/lib/sync/chat";
import { Store } from "@/lib/sync/store";
import { MAX_TOTAL_BASE64, prepareImage, type Attachment } from "./attachments";

const drafts = new Map<string, string>();
const MAX_DRAFTS = 50;

export const getDraft = (key: string): string => drafts.get(key) ?? "";

export function setDraft(key: string, text: string): void {
  drafts.delete(key);
  if (text === "") return;
  drafts.set(key, text);
  if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
}

// Image drafts have a smaller budget than text (up to 3.6M base64 characters
// plus previews per draft). Scope them to the current login, even across a
// forget + relink in the same tab. No File, preview or draft goes to disk.
const MAX_IMAGE_DRAFTS = 5;
const MAX_IMAGES = 6;
const imageDrafts = new WeakMap<object, Map<string, ImageDraft>>();

export function imageDraft(scope: object, key: string): ImageDraft {
  return imageDrafts.get(scope)?.get(key) ?? new ImageDraft(scope, key);
}

/** Conversion follows the draft across session changes, even mid-paste. */
class ImageDraft {
  readonly state = new Store<{ images: Attachment[]; pending: number }>({ images: [], pending: 0 });
  private chain = Promise.resolve();

  constructor(private scope: object, private key: string) {}

  private save(images: Attachment[], pending: number) {
    const cache = imageDrafts.get(this.scope) ?? new Map<string, ImageDraft>();
    imageDrafts.set(this.scope, cache);
    cache.delete(this.key);
    if (images.length || pending) cache.set(this.key, this);
    if (cache.size > MAX_IMAGE_DRAFTS) cache.delete(cache.keys().next().value!);
    this.state.set({ images, pending });
  }

  remove(index: number) {
    const { images, pending } = this.state.get();
    this.save(images.filter((_, i) => i !== index), pending);
  }

  clear() {
    if (!this.state.get().pending) this.save([], 0);
  }

  async add(files: Blob[]) {
    // Reserve slots before awaiting anything. Rapid pastes and drops share
    // the same queue, and a large selection only decodes what can fit.
    const { images, pending } = this.state.get();
    const picked = files.slice(0, MAX_IMAGES - images.length - pending);
    let skipped = files.length - picked.length;
    let failed = 0;
    if (picked.length) {
      this.save(images, pending + picked.length);
      this.chain = this.chain.then(async () => {
        for (const file of picked) {
          const a = await prepareImage(file).catch(() => null);
          // A slow decode must never resurrect a draft evicted in the meantime.
          if (imageDrafts.get(this.scope)?.get(this.key) !== this) break;
          const cur = this.state.get();
          let next = cur.images;
          if (!a) failed++;
          else if (next.reduce((n, i) => n + i.data.length, a.data.length) > MAX_TOTAL_BASE64) skipped++;
          else next = [...next, a];
          this.save(next, cur.pending - 1);
        }
      });
      await this.chain;
    }
    return { skipped, failed };
  }
}

type Listener = (text: string) => void;
const listeners = new Map<string, Listener>();

/** The mounted composer of a session registers here to take prefills. */
export function onPrefill(key: string, l: Listener): () => void {
  listeners.set(key, l);
  return () => {
    if (listeners.get(key) === l) listeners.delete(key);
  };
}

/** Puts `text` into the session's composer (an unmounted one gets it as its draft). */
export function prefill(key: string, text: string): void {
  setDraft(key, text);
  listeners.get(key)?.(text);
}

/** Set by the chat screen when its composer accepts "Edit & resend". */
export const ResendContext = createContext<((text: string) => void) | null>(null);

// ---- recall ---------------------------------------------------------------------

const MAX_HISTORY = 50;

/** The user's sent messages, oldest first, consecutive repeats dropped. */
export function sentHistory(blocks: readonly Block[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type !== "user" || !b.text.trim() || b.pending === "failed") continue;
    if (out.at(-1) !== b.text) out.push(b.text);
  }
  return out.slice(-MAX_HISTORY);
}

/** Steps through `entries` (oldest first). `pos` is the cursor, `entries.length`
 * meaning "not browsing". Up goes older; down goes newer and finally back to
 * an empty composer. Null: nothing to do (already at the oldest). */
export function recall(entries: readonly string[], pos: number, dir: "up" | "down"): { pos: number; text: string } | null {
  const cur = Math.min(Math.max(pos, 0), entries.length);
  if (dir === "up") return cur === 0 ? null : { pos: cur - 1, text: entries[cur - 1]! };
  if (cur >= entries.length) return null;
  const next = cur + 1;
  return { pos: next, text: next === entries.length ? "" : entries[next]! };
}
