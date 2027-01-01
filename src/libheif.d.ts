// The part of libheif-js we use; the package's own types don't cover its JS API.
declare module "libheif-js/libheif-wasm/libheif.js" {
  interface HeifImage {
    is_primary(): boolean;
    get_width(): number;
    get_height(): number;
    /** Fills `pixels` with RGBA; the callback gets null on failure. */
    display(pixels: ImageData, done: (pixels: ImageData | null) => void): void;
  }
  export default function libheif(options: { wasmBinary: ArrayBuffer }): {
    HeifDecoder: new () => { decode(file: ArrayBuffer): HeifImage[] };
  };
}
