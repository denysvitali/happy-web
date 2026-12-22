// Markdown file links, inline images and Read results. Fetched from the
// session's own file RPCs while the session runs (over `bash`, which unlike
// readFile reaches outside the session's cwd, where agy keeps its scratch).
// It shows the file as it is now, which may differ from what the agent saw.
import { Button, Modal } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, use, useRef, useState, type ReactNode } from "react";
import { fetchAnyFile, imageType, PREVIEW_LIMIT, saveBlob, type FileRpc } from "@/lib/sync/files";
import { ImageStrip } from "../images";
import { ImageSession } from "./agent-session";
import classes from "../chat.module.css";

const Lightbox = lazy(() => import("../lightbox"));

function readPreview({ account, session }: ImageSession, path: string, signal: AbortSignal) {
  const sessionId = session.id;
  const rpc: FileRpc = {
    readFile: (p) => account.readFile(sessionId, p),
    bash: (c, stdin) => account.bash(sessionId, c, stdin),
    writeFile: () => Promise.reject(new Error("read-only")),
    agent: { key: `${sessionId}:${session.meta.lifecycleStateSince}`, call: (method, params, ms) => account.rpcJson(sessionId, method, params, ms) },
  };
  // The agent may read outside the session's cwd (agy's brain dir).
  return fetchAnyFile(rpc, path, PREVIEW_LIMIT, signal);
}

interface Props {
  path: string;
  /** Provided for Markdown images, omitted for Read cards. */
  inline?: { alt: string; replyKey: string };
}

export function SessionImage({ path, inline }: Props) {
  const files = use(ImageSession);
  if (!files) return inline?.alt ?? null;
  return <Fetched key={path} {...files} path={path} inline={inline} />;
}

function usePreview(files: ImageSession, path: string, replyKey?: string) {
  const { session } = files;
  const online = session.active && !session.archived;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const mime = imageType(name);
  const image = typeof mime === "string";
  const query = useQuery({
    queryKey: ["sessionPreview", session.id, path, replyKey],
    enabled: online,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const blob = await readPreview(files, path, signal);
      if (image) return { src: await dataUrl(new Blob([blob], { type: mime })) };
      // Only render small UTF-8 files as plain text, never as HTML.
      if (blob.size <= 1024 * 1024) {
        const text = await blob.text();
        if (!text.includes("\0") && !text.includes("\uFFFD")) return { blob, text };
      }
      return { blob };
    },
  });
  return { query, name, online, image };
}

function Fetched({ path, inline, ...files }: Props & ImageSession) {
  const { query: q, name, online } = usePreview(files, path, inline?.replyKey);
  const [broken, setBroken] = useState(false);
  const label = inline?.alt ?? name;
  if (broken) return <span className={classes.dim}>{label} · Couldn't decode image</span>;
  if (q.data?.src) return <ImageStrip images={[q.data.src]} inline={inline && { alt: label, name, onError: () => setBroken(true) }} />;
  if (!online) return <span className={classes.dim}>{label} · viewable while the session runs</span>;
  if (q.isError) return <span className={classes.dim}>{label} · Couldn't load image: {q.error.message}</span>;
  return <span className={classes.dim}>{label} · Loading image…</span>;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error ?? new Error("read failed"));
    r.readAsDataURL(blob);
  });
}

type LinkProps = { path: string; replyKey: string };

export function SessionFileLink({ path, replyKey, children }: LinkProps & { children: ReactNode }) {
  const files = use(ImageSession);
  const opener = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  if (!files) return children;
  const close = () => {
    setOpened(false);
    opener.current?.focus();
  };
  return (
    <>
      <button type="button" ref={opener} className={classes.fileLink} title={path} aria-haspopup="dialog" onClick={() => setOpened(true)}>
        {children}
      </button>
      {opened && <FilePreview files={files} path={path} replyKey={replyKey} onClosed={close} />}
    </>
  );
}

function FilePreview({ files, path, replyKey, onClosed }: LinkProps & { files: ImageSession; onClosed: () => void }) {
  const { query, name, online, image } = usePreview(files, path, replyKey);
  const [opened, setOpened] = useState(true);
  const modal = { opened, onClose: () => setOpened(false), onClosed };
  const { data, error } = query;
  const problem = error?.message ?? (!online && !data ? "File available while the session runs." : null);
  if (image && !problem) {
    return (
      <Suspense fallback={null}>
        <Lightbox {...modal} images={[data?.src ?? ""]} names={[name]} index={0} onIndex={() => {}} />
      </Suspense>
    );
  }
  return (
    <Modal opened={opened} onClose={modal.onClose} onExitTransitionEnd={onClosed} returnFocus={false} title={name} size="lg" centered>
      {data?.blob ? (
        <>
          <Button variant="light" size="xs" onClick={() => saveBlob(data.blob, name)}>Download file</Button>
          {data.text === undefined ? <p>Preview unavailable.</p> : <pre className={classes.fileText}>{data.text || "Empty file"}</pre>}
        </>
      ) : problem ?? "Loading file…"}
    </Modal>
  );
}
