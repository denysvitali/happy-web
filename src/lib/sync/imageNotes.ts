// How a message names images that were stored in the session (imageFiles.ts).
// Pure text: startup code and the e2e mock load this without the file transfer code.

/** Server cap on one message's encrypted content (maxMessageContentBytes). */
export const MAX_MESSAGE_CONTENT = 2 * 1024 * 1024;

const PATH = String.raw`/tmp/happy-image-\w+/image-\d+\.(?:png|jpg)`;
export const STORED_IMAGE = new RegExp(`^${PATH}$`);
/** Shaped like Claude Code's own image notes, which no client shows as text. */
const NOTE = new RegExp(String.raw`^\[Image attached by the user, open this file to see it: (${PATH})\]$`, "gm");

export interface ImageData {
  mime: string;
  data: string;
  /** Pixels, when known. */
  width?: number;
  height?: number;
}

export function withImageFiles(text: string, paths: readonly string[]): string {
  const notes = paths.map((p) => `[Image attached by the user, open this file to see it: ${p}]`).join("\n");
  return text.trim() ? `${text}\n\n${notes}` : notes;
}

/** Paths of the images `withImageFiles` named in a message. */
export function imageFilesOf(text: string): string[] {
  return [...text.matchAll(NOTE)].map((m) => m[1]!);
}
