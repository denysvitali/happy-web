// How a message names an image that is stored apart from it (happy-cli-go
// docs/operations/compact-wire.md). Pure: startup code loads this without the
// transfer code (blobs.ts).

export interface BlobRef {
  /** Lowercase hex SHA-256 of the ciphertext. */
  id: string;
  mime: string;
  /** Pixels, when the sender knew them. */
  width?: number;
  height?: number;
}

const BLOB_URI = /^happy-blob:([0-9a-f]{64})\?([^\s#]+)$/;
const IMAGE_MIME = /^image\/[\w.+-]+$/;

const pixels = (v: string | null) => (v && /^[1-9]\d{0,4}$/.test(v) ? Number(v) : undefined);

export const isBlobUri = (v: unknown): v is string => typeof v === "string" && v.startsWith("happy-blob:");

export function parseBlobUri(uri: unknown): BlobRef | undefined {
  const m = isBlobUri(uri) ? BLOB_URI.exec(uri) : null;
  if (!m) return undefined;
  const q = new URLSearchParams(m[2]);
  const mime = q.get("mime") ?? "";
  if (!IMAGE_MIME.test(mime)) return undefined;
  const [width, height] = [pixels(q.get("w")), pixels(q.get("h"))];
  return { id: m[1]!, mime, ...(width && height && { width, height }) };
}

export function blobUri(ref: BlobRef, bytes: number): string {
  const size = ref.width && ref.height ? `&w=${ref.width}&h=${ref.height}` : "";
  return `happy-blob:${ref.id}?mime=${encodeURIComponent(ref.mime)}${size}&bytes=${bytes}`;
}

/** The image a block or string holds, as something an `<img>` or ImageStrip
 * takes: a `data:` URL, or the blob URI when it is stored apart. */
export function imageUrl(mime: string | undefined, data: unknown, ...uris: unknown[]): string | undefined {
  const uri = uris.find((u) => parseBlobUri(u));
  if (uri) return uri as string;
  if (!mime?.startsWith("image/") || typeof data !== "string" || !data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return undefined;
  return `data:${mime};base64,${data.replace(/\s+/g, "")}`;
}

const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/;
/** An image given as one string, as in Codex's `image_url`. */
export const imageString = (v: unknown): string | undefined => (typeof v === "string" && (DATA_IMAGE.test(v) || parseBlobUri(v)) ? v : undefined);
