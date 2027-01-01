// Markdown file links, inline images and Read results. Fetched from the
// session's own file RPCs while the session runs (over `bash`, which unlike
// readFile reaches outside the session's cwd, where agy keeps its scratch).
// It shows the file as it is now, which may differ from what the agent saw:
// every mount checks the file's checksum, and only a changed one is re-read.
import { Button, Group, Modal, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, use, useRef, useState, type ReactNode } from "react";
import { percent, toggleDownload, useDownloads } from "@/components/files/downloads";
import { checkFile, fetchAnyFile, formatSize, imageType, PREVIEW_LIMIT, TEXT_PREVIEW_LIMIT, type FileRpc } from "@/lib/sync/files";
import { ImageStrip } from "../images";
import { ImageSession } from "./agent-session";
import classes from "../chat.module.css";

const Lightbox = lazy(() => import("../lightbox"));

function previewRpc({ account, session }: ImageSession): FileRpc {
  const sessionId = session.id;
  return {
    // No `readFile`: it stops at the session's cwd.
    bash: (c, stdin) => account.bash(sessionId, c, stdin),
    writeFile: () => Promise.reject(new Error("read-only")),
    agent: { key: `${sessionId}:${session.meta.lifecycleStateSince}`, call: (method, params, ms) => account.rpcJson(sessionId, method, params, ms) },
  };
}

interface Preview {
  size: number;
  /** `checkFile` version of the file this came from; none if it is too big
   * to preview, so nothing was fetched. */
  version?: string;
  /** Images, as a data URL. */
  src?: string;
  text?: string;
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
  const client = useQueryClient();
  const fileKey = ["sessionPreview", session.id, path];
  const query = useQuery({
    queryKey: [...fileKey, replyKey],
    enabled: online,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<Preview> => {
      const rpc = previewRpc(files);
      const { size, version } = await checkFile(rpc, path, image ? PREVIEW_LIMIT : TEXT_PREVIEW_LIMIT);
      if (!version) return { size };
      // Another reply may already hold these very bytes.
      const same = client.getQueriesData<Preview>({ queryKey: fileKey }).find(([, p]) => p?.version === version)?.[1];
      if (same) return same;
      const blob = await fetchAnyFile(rpc, path, size, signal);
      if (image) return { size, version, src: await dataUrl(new Blob([blob], { type: mime })) };
      const text = await blob.text();
      return text.includes("\0") || text.includes("\uFFFD") ? { size, version } : { size, version, text };
    },
  });
  return { query, name, online, image };
}

function Fetched({ path, inline, ...files }: Props & ImageSession) {
  const { query: q, name, online } = usePreview(files, path, inline?.replyKey);
  const [broken, setBroken] = useState<string>();
  const label = inline?.alt ?? name;
  if (broken && broken === q.data?.src) return <span className={classes.dim}>{label} · Couldn't decode image</span>;
  if (q.data?.src) return <ImageStrip images={[q.data.src]} inline={inline && { alt: label, name, onError: () => setBroken(q.data?.src) }} />;
  if (!online) return <span className={classes.dim}>{label} · viewable while the session runs</span>;
  if (q.isError) return <span className={classes.dim}>{label} · Couldn't load image: {q.error.message}</span>;
  if (q.data) return <span className={classes.dim}>{label} · Too big to preview ({formatSize(q.data.size)})</span>;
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
  const transfer = useDownloads(files.session.id).get(path);
  // Nothing until the check is back: never the old file.
  const { data, error } = query.isFetching ? { data: undefined, error: null } : query;
  const problem = error?.message ?? (!online && !data ? "File available while the session runs." : null);
  const html = /\.html?$/i.test(name) ? data?.text : undefined;
  if (image && !problem && (!data || data.src)) {
    return (
      <Suspense fallback={null}>
        <Lightbox {...modal} images={[data?.src ?? ""]} names={[name]} index={0} onIndex={() => {}} />
      </Suspense>
    );
  }
  return (
    <Modal
      opened={opened}
      onClose={modal.onClose}
      onExitTransitionEnd={onClosed}
      returnFocus={false}
      title={name}
      withCloseButton={!!html}
      closeButtonProps={{ "aria-label": "Close preview" }}
      size={html ? "100%" : "lg"}
      centered
    >
      {data && !problem ? (
        <>
          <Group gap="sm">
            <Button variant="light" size="xs" disabled={!online} onClick={() => toggleDownload(previewRpc(files), files.session.id, path, name, data.size)}>
              {transfer ? `Downloading ${percent(transfer)}% · Cancel` : "Download file"}
            </Button>
            <Text size="xs" c="dimmed">{formatSize(data.size)}</Text>
          </Group>
          {html ? (
            <iframe
              className={classes.htmlPreview}
              title={name}
              src={`${import.meta.env.BASE_URL}html-preview.html`}
              onLoad={(event) => event.currentTarget.contentWindow?.postMessage(html, location.origin)}
            />
          ) : data.text === undefined ? <p>Preview unavailable.</p> : <pre className={classes.fileText}>{data.text || "Empty file"}</pre>}
        </>
      ) : problem ?? "Loading file…"}
    </Modal>
  );
}
