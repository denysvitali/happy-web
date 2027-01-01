// Picked/pasted/dropped files into Anthropic base64 image blocks, within the
// limits below (the server's JSON cap is the binding one).
import { decodeHeic, isHeif } from "./heic";

/** Long edge after downscaling: the API's sweet spot. */
const MAX_DIMENSION = 1568;
/** Per-image base64 cap: happy-cli-go's JSON limit is the binding one. */
export const MAX_IMAGE_BASE64 = 3_400_000;
/** Total base64 across the images of one message. */
export const MAX_TOTAL_BASE64 = 3_600_000;
const SEND_AS_IS = new Set(["image/png", "image/jpeg"]);

export interface Attachment {
  /** `data:` URL, used for the preview and stored on the optimistic row. */
  url: string;
  mime: "image/png" | "image/jpeg";
  /** Base64 payload of the Anthropic `image` block. */
  data: string;
  width: number;
  height: number;
}

const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error ?? new Error("could not read the image"));
    r.readAsDataURL(blob);
  });

const encode = (canvas: HTMLCanvasElement, mime: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode the image"))), mime, quality));

/** What the composer takes. Many systems give HEIC files no type, only a name. */
export const isImage = (file: Blob): boolean => file.type.startsWith("image/") || (file instanceof File && /\.hei[cf]$/i.test(file.name));
/** The file picker's filter, matching `isImage`. */
export const IMAGE_ACCEPT = "image/*,.heic,.heif";

/** Downscales to MAX_DIMENSION and re-encodes as JPEG until it fits;
 * small PNG/JPEG files are sent untouched. */
export async function prepareImage(file: Blob): Promise<Attachment> {
  if (!isImage(file)) throw new Error("Only images can be attached");
  // Use the same decoder as the preview. Some browsers can display
  // images that createImageBitmap cannot decode.
  const image = new Image();
  const url = URL.createObjectURL(file);
  let heic: ImageBitmap | undefined;
  try {
    image.src = url;
    try {
      await image.decode();
    } catch (e) {
      if (!(await isHeif(file))) throw e;
      heic = await decodeHeic(file);
    }
    const { width, height } = heic ?? { width: image.naturalWidth, height: image.naturalHeight };
    if (!width || !height) throw new Error("Image has no dimensions");
    const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
    if (!heic && scale === 1 && SEND_AS_IS.has(file.type) && file.size * 1.37 < MAX_IMAGE_BASE64) {
      const data = await toBase64(file);
      const mime = file.type as Attachment["mime"];
      return { url: `data:${mime};base64,${data}`, mime, data, width, height };
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("could not process the image");
    ctx.fillStyle = "#fff"; // JPEG has no alpha: flatten onto white
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(heic ?? image, 0, 0, canvas.width, canvas.height);
    for (let q = 0.88; ; q -= 0.12) {
      const data = await toBase64(await encode(canvas, "image/jpeg", q));
      if (data.length <= MAX_IMAGE_BASE64 || q < 0.4) {
        if (data.length > MAX_IMAGE_BASE64) throw new Error("Image is too large to send");
        return { url: `data:image/jpeg;base64,${data}`, mime: "image/jpeg", data, width: canvas.width, height: canvas.height };
      }
    }
  } finally {
    heic?.close();
    URL.revokeObjectURL(url);
  }
}
