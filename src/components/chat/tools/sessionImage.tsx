// An image a Read call looked at whose result carries no pixels (Antigravity
// feeds the image to its model and returns an empty result): fetched from the
// session's own file RPCs, like the file browser, while the session runs.
// It shows the file as it is now, which may differ from what the agent saw.
import { useQuery } from "@tanstack/react-query";
import { use } from "react";
import { useAccount } from "@/app/auth";
import { useSessions } from "@/app/hooks";
import { fetchFile, formatSize, imageType, PREVIEW_LIMIT, type FileRpc } from "@/lib/sync/files";
import { ImageStrip } from "../images";
import { AgentSession } from "./agent-session";
import classes from "../chat.module.css";

export function SessionImage({ path }: { path: string }) {
  const sessionId = use(AgentSession);
  // Without a session (demo, tests) there is nothing to fetch from.
  return sessionId ? <Fetched sessionId={sessionId} path={path} /> : null;
}

function Fetched({ sessionId, path }: { sessionId: string; path: string }) {
  const account = useAccount();
  const sessions = useSessions();
  const s = sessions.data?.find((x) => x.id === sessionId);
  const online = !!s && s.active && !s.archived;
  const q = useQuery({
    queryKey: ["sessionImage", sessionId, path],
    enabled: online,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const slash = path.lastIndexOf("/");
      const name = path.slice(slash + 1);
      const entry = (await account.listDirectory(sessionId, path.slice(0, slash) || "/")).find((e) => e.name === name);
      if (!entry || entry.type !== "file") throw new Error("file not found");
      if (entry.size > PREVIEW_LIMIT) throw new Error(`too big to preview (${formatSize(entry.size)})`);
      const rpc: FileRpc = {
        readFile: (p) => account.readFile(sessionId, p),
        bash: (c, stdin) => account.bash(sessionId, c, stdin),
        writeFile: () => Promise.reject(new Error("read-only")),
      };
      const blob = await fetchFile(rpc, path, entry.size, undefined, signal);
      // A data: URL needs no revoking; the query cache drops it with the rest.
      return dataUrl(new Blob([blob], { type: imageType(name) ?? "" }));
    },
  });
  if (q.data) return <ImageStrip images={[q.data]} />;
  if (!online) return <span className={classes.dim}>Image · viewable while the session runs</span>;
  if (q.isError) return <span className={classes.dim}>Couldn't load image: {q.error.message}</span>;
  return <span className={classes.dim}>Loading image…</span>;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error ?? new Error("read failed"));
    r.readAsDataURL(blob);
  });
}
