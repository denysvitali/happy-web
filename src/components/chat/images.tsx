// Image thumbnails (sent and to-be-sent); tapping one opens the lightbox,
// loaded on first use.
import { X } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import classes from "./chat.module.css";

const Lightbox = lazy(() => import("./lightbox"));

interface ImageStripProps {
  images: string[];
  align?: "start" | "end";
  onRemove?: (i: number) => void;
  /** A single image in Markdown. Keep the markup valid inside a paragraph. */
  inline?: { alt: string; name: string; onError: () => void };
}

/** Row of thumbnails; tap one to see it full size. `onRemove` turns them
 * into removable composer chips. */
export function ImageStrip({ images, align = "start", onRemove, inline }: ImageStripProps) {
  const [shown, setShown] = useState(0);
  const [opened, setOpened] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      <span className={classes.images} data-inline={inline ? true : undefined} data-align={align} data-editable={onRemove ? true : undefined}>
        {images.map((src, i) => (
          <span key={i} className={classes.thumb}>
            <button
              type="button"
              className={classes.thumbButton}
              onClick={(e) => {
                opener.current = e.currentTarget;
                setLoaded(true);
                setShown(i);
                setOpened(true);
              }}
              aria-label={inline ? `View image: ${inline.alt}` : `View image ${i + 1}`}
            >
              <img src={src} alt={inline?.alt ?? ""} onError={inline?.onError} />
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
          <Lightbox images={images} names={inline ? [inline.name] : undefined} index={Math.min(shown, images.length - 1)} opened={opened} onIndex={setShown} onClose={() => setOpened(false)} onClosed={() => opener.current?.focus()} />
        </Suspense>
      )}
    </>
  );
}
