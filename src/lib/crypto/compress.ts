// Compressed plaintext (happy-cli-go docs/operations/compact-wire.md): inside
// the unchanged encryption envelope sits either JSON or 0x01 || raw DEFLATE of
// it. JSON never starts with 0x01.
import { concatBytes } from "./base64";

export const COMPRESSED = 0x01;
/** Shorter plaintexts are not worth compressing. */
const MIN_COMPRESS = 512;

/** `json`, compressed when that makes it smaller. Only for readers known to accept it. */
export async function compress(json: Uint8Array): Promise<Uint8Array> {
  if (json.length < MIN_COMPRESS) return json;
  const packed = new Response(new Blob([json as BufferSource]).stream().pipeThrough(new CompressionStream("deflate-raw")));
  const out = concatBytes(new Uint8Array([COMPRESSED]), new Uint8Array(await packed.arrayBuffer()));
  return out.length < json.length ? out : json;
}

/** Inflates `data` (without the marker) up to `max` bytes. The stream itself
 * rejects truncated input and, in browsers, anything after the final block. */
export async function inflate(data: Uint8Array, max: number): Promise<Uint8Array> {
  const reader = new Blob([data as BufferSource]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatBytes(...chunks);
    size += value.length;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      throw new Error(`decrypted payload too large: over ${max} bytes`);
    }
    chunks.push(value);
  }
}
