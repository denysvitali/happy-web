// Images too big for one message travel as files: they are written to /tmp in the
// session and the message only names them, so the agent opens them itself.
import { FileError, retryTransient, type FileRpc } from "./files";
import { STORED_IMAGE, type ImageData } from "./imageNotes";

/** File name on stdin's first line, base64 after it; prints the path. A fresh
 * private directory each time: /tmp is shared, so no name in it can be trusted. */
export const STORE_IMAGE = `umask 077; IFS= read -r n && d=$(mktemp -d /tmp/happy-image-XXXXXXXX) && base64 -d > "$d/$n" && printf %s "$d/$n"`;

/** Writes the images into the session, in order, and returns their paths. */
export async function storeImages(bash: FileRpc["bash"], images: readonly ImageData[]): Promise<string[]> {
  const paths: string[] = [];
  for (const [i, { mime, data }] of images.entries()) {
    const name = `image-${i + 1}.${mime === "image/png" ? "png" : "jpg"}`;
    const r = await retryTransient(() => bash(STORE_IMAGE, `${name}\n${data}`));
    const path = r.stdout.trim();
    if (!r.success || !STORED_IMAGE.test(path)) throw new FileError(r.stderr.trim() || r.error || "Could not store the image in the session");
    paths.push(path);
  }
  return paths;
}
