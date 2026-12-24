// Image thumbnails (sent and to-be-sent); tapping one opens the lightbox,
// loaded on first use. An image stored apart from its message (a blob URI) is
// fetched once it comes near the screen, into a box of its final size.
import { useQueries } from "@tanstack/react-query";
import { LoaderCircle, RotateCw, X } from "lucide-react";
import { lazy, Suspense, use, useEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import { isBlobUri, parseBlobUri, type BlobRef } from "@/lib/sync/blobRef";
import { retryBlob } from "@/lib/sync/blobs";
import { ImageSession } from "./tools/agent-session";
import classes from "./chat.module.css";

const Lightbox = lazy(() => import("./lightbox"));

interface ImageStripProps {
  /** `data:` URLs or blob URIs. */
  images: string[];
  align?: "start" | "end";
  onRemove?: (i: number) => void;
  /** A single image in Markdown. Keep the markup valid inside a paragraph. */
  inline?: { alt: string; name: string; onError: () => void };
}

/** Row of thumbnails; tap one to see it full size. `onRemove` turns them
 * into removable composer chips. */
export function ImageStrip(props: ImageStripProps) {
  return props.images.some(isBlobUri) ? <BlobStrip {...props} /> : <Strip {...props} />;
}

/** An image that is not here yet, or the box it was given while it wasn't. */
interface Slot {
  style: CSSProperties | undefined;
  /** Set once loading failed for good. */
  retry?: (() => void) | undefined;
}

/** The thumbnail limits of `.thumbButton img`. */
const MAX_THUMB = { width: 320, height: 260 };

function thumbBox({ width, height }: BlobRef): CSSProperties | undefined {
  if (!width || !height) return undefined;
  const scale = Math.min(1, MAX_THUMB.width / width, MAX_THUMB.height / height);
  return { width: Math.max(1, Math.round(width * scale)), aspectRatio: `${width} / ${height}` };
}

/** How far from the screen an image starts to load. */
const NEAR = "800px";

/** True from the first time the element comes near the screen. */
function useNear(): [Ref<HTMLSpanElement>, boolean] {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !ref.current) return;
    // The transcript scrolls inside the page: `scrollMargin` is what widens its box.
    const options: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: NEAR, scrollMargin: NEAR };
    const seen = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setNear(true), options);
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, [near]);
  return [ref, near];
}

const RETRIES = 8;

function BlobStrip(props: ImageStripProps) {
  const from = use(ImageSession);
  const [ref, near] = useNear();
  const refs = props.images.map(parseBlobUri);
  const loads = useQueries({
    queries: refs.map((blob, i) => ({
      queryKey: ["blob", from?.session.id, blob?.id ?? i],
      enabled: near && !!blob && !!from,
      queryFn: ({ signal }: { signal: AbortSignal }) => from!.account.blobImage(from!.session.id, blob!, signal),
      staleTime: Infinity,
      gcTime: 60_000, // decrypted, and quick to read again from disk
      retry: (n: number, e: Error) => n < RETRIES && retryBlob(e),
      retryDelay: (n: number) => Math.min(1000 * 2 ** n, 30_000),
    })),
  });
  const slots = refs.map((blob, i): Slot | undefined => blob && { style: thumbBox(blob), retry: loads[i]!.isError ? () => void loads[i]!.refetch() : undefined });
  const images = props.images.map((src, i) => (isBlobUri(src) ? (loads[i]!.data ?? "") : src));
  return <Strip {...props} images={images} slots={slots} rowRef={ref} />;
}

/** An empty `images` entry has a slot and is still loading. */
function Strip({ images, align = "start", onRemove, inline, slots, rowRef }: ImageStripProps & { slots?: (Slot | undefined)[]; rowRef?: Ref<HTMLSpanElement> }) {
  const [shown, setShown] = useState(0);
  const [opened, setOpened] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const show = (i: number) => {
    slots?.[i]?.retry?.();
    setShown(i);
  };
  return (
    <>
      <span ref={rowRef} className={classes.images} data-inline={inline ? true : undefined} data-align={align} data-editable={onRemove ? true : undefined}>
        {images.map((src, i) => (
          <span key={i} className={classes.thumb}>
            <button
              type="button"
              className={classes.thumbButton}
              style={slots?.[i]?.style}
              data-boxed={slots?.[i]?.style ? true : undefined}
              onClick={(e) => {
                if (slots?.[i]?.retry) return slots[i].retry();
                opener.current = e.currentTarget;
                setLoaded(true);
                setShown(i);
                setOpened(true);
              }}
              aria-label={slots?.[i]?.retry ? `Load image ${i + 1} again` : inline ? `View image: ${inline.alt}` : `View image ${i + 1}`}
            >
              {src ? (
                <img src={src} alt={inline?.alt ?? ""} onError={inline?.onError} />
              ) : (
                <span className={classes.thumbEmpty}>{slots?.[i]?.retry ? <><RotateCw size={14} /> Couldn't load</> : <LoaderCircle size={18} className={classes.spinner} />}</span>
              )}
            </button>
            {onRemove && (
              <button type="button" className={classes.thumbRemove} onClick={() => onRemove(i)} aria-label={`Remove image ${i + 1}`}>
                <X size={11} strokeWidth={3} />
              </button>
            )}
          </span>
        ))}
      </span>
      {loaded && (
        <Suspense fallback={null}>
          <Lightbox images={images} names={inline ? [inline.name] : undefined} index={Math.min(shown, images.length - 1)} opened={opened} onIndex={show} onClose={() => setOpened(false)} onClosed={() => opener.current?.focus()} />
        </Suspense>
      )}
    </>
  );
}
