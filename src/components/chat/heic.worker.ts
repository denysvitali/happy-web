// Runs libheif (WebAssembly) off the main thread. The page's CSP forbids
// WebAssembly; a worker loaded from a URL does not inherit a <meta> policy, so
// the page's own policy stays strict.
import libheif from "libheif-js/libheif-wasm/libheif.js";
import wasmUrl from "libheif-js/libheif-wasm/libheif.wasm?url";

export type HeicReply = { bitmap: ImageBitmap } | { error: string };

async function decode(file: Blob): Promise<ImageBitmap> {
  const res = await fetch(wasmUrl);
  if (!res.ok) throw new Error("could not load the HEIC decoder");
  const heif = libheif({ wasmBinary: await res.arrayBuffer() });
  const images = new heif.HeifDecoder().decode(await file.arrayBuffer());
  const image = images.find((i) => i.is_primary()) ?? images[0];
  if (!image) throw new Error("not a readable HEIC image");
  const pixels = new ImageData(image.get_width(), image.get_height());
  await new Promise<void>((resolve, reject) => image.display(pixels, (done) => (done ? resolve() : reject(new Error("could not decode the HEIC image")))));
  return createImageBitmap(pixels);
}

self.onmessage = ({ data }: MessageEvent<Blob>) => {
  decode(data).then(
    (bitmap) => self.postMessage({ bitmap } satisfies HeicReply, { transfer: [bitmap] }),
    (e: unknown) => self.postMessage({ error: e instanceof Error ? e.message : String(e) } satisfies HeicReply),
  );
};
