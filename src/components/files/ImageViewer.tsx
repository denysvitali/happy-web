// The file browser's image viewer: the chat lightbox over a folder's images,
// each fetched (fetchFile) when first shown and kept as an object URL until
// the viewer closes.
import { notifications } from "@mantine/notifications";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { fetchFile, imageType, type FileRpc } from "@/lib/sync/files";

const Lightbox = lazy(() => import("@/components/chat/lightbox"));

export interface ViewerImage {
  name: string;
  /** Absolute path. */
  path: string;
  size: number;
}

export default function ImageViewer({ rpc, images, start, onClosed }: { rpc: FileRpc; images: readonly ViewerImage[]; start: number; onClosed: () => void }) {
  const [index, setIndex] = useState(start);
  const [opened, setOpened] = useState(true);
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(new Map());
  const owned = useRef(new Set<string>());
  const current = images[index];

  useEffect(() => {
    const all = owned.current;
    return () => all.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  const path = current?.path;
  const have = path ? urls.has(path) : true;
  useEffect(() => {
    if (!current || have) return;
    const abort = new AbortController();
    fetchFile(rpc, current.path, current.size, undefined, abort.signal).then(
      (blob) => {
        if (abort.signal.aborted) return;
        const url = URL.createObjectURL(new Blob([blob], { type: imageType(current.name) ?? "" }));
        owned.current.add(url);
        setUrls((m) => new Map(m).set(current.path, url));
      },
      (err: unknown) => {
        if (abort.signal.aborted) return;
        notifications.show({ color: "red", title: `Couldn't open ${current.name}`, message: err instanceof Error ? err.message : String(err) });
        setOpened(false);
      },
    );
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `current` is keyed by its path
  }, [rpc, path, have]);

  return (
    <Suspense fallback={null}>
      <Lightbox
        images={images.map((i) => urls.get(i.path) ?? "")}
        names={images.map((i) => i.name)}
        index={index}
        opened={opened}
        onIndex={setIndex}
        onClose={() => setOpened(false)}
        onClosed={onClosed}
      />
    </Suspense>
  );
}
