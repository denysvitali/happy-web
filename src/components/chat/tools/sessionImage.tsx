// An inline sandbox: image or a Read result without pixels. Fetched from the
// session's own file RPCs while the session runs (over `bash`, which unlike
// readFile reaches outside the session's cwd, where agy keeps its scratch).
// It shows the file as it is now, which may differ from what the agent saw.
import { useQuery } from "@tanstack/react-query";
import { use, useState } from "react";
import { fetchAnyFile, imageType, PREVIEW_LIMIT, type FileRpc } from "@/lib/sync/files";
import { ImageStrip } from "../images";
import { ImageSession } from "./agent-session";
import classes from "../chat.module.css";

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

function Fetched({ account, session, path, inline }: Props & ImageSession) {
  const sessionId = session.id;
  const online = session.active && !session.archived;
  const [broken, setBroken] = useState(false);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const q = useQuery({
    queryKey: ["sessionImage", sessionId, path, inline?.replyKey],
    enabled: online,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const rpc: FileRpc = {
        readFile: (p) => account.readFile(sessionId, p),
        bash: (c, stdin) => account.bash(sessionId, c, stdin),
        writeFile: () => Promise.reject(new Error("read-only")),
      };
      // The agent may read outside the session's cwd (agy's brain dir).
      const blob = await fetchAnyFile(rpc, path, PREVIEW_LIMIT, signal);
      // A data: URL needs no revoking; the query cache drops it with the rest.
      return dataUrl(new Blob([blob], { type: imageType(name) ?? "" }));
    },
  });
  const label = inline?.alt ?? name;
  if (broken) return <span className={classes.dim}>{label} · Couldn't decode image</span>;
  if (q.data) return <ImageStrip images={[q.data]} inline={inline && { alt: label, name, onError: () => setBroken(true) }} />;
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
