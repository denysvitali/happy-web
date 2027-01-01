// HEIC photos (iPhones, newer Androids) in browsers that cannot decode them:
// everything but Safari. The decoder is ~0.5 MB gzipped, so it loads on use.
import type { HeicReply } from "./heic.worker";

/** Starts like a HEIF container, whatever the file's name or type claims. */
export async function isHeif(file: Blob): Promise<boolean> {
  return (await file.slice(4, 8).text()) === "ftyp";
}

/** Decodes the main picture, upright. The caller closes the bitmap. A worker
 * per picture: the page stays responsive and the decoder's memory is freed. */
export async function decodeHeic(file: Blob): Promise<ImageBitmap> {
  const worker = new Worker(new URL("./heic.worker.ts", import.meta.url), { type: "module" });
  try {
    return await new Promise<ImageBitmap>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<HeicReply>) => ("bitmap" in data ? resolve(data.bitmap) : reject(new Error(data.error)));
      worker.onerror = () => reject(new Error("could not load the HEIC decoder"));
      worker.postMessage(file);
    });
  } finally {
    worker.terminate();
  }
}
