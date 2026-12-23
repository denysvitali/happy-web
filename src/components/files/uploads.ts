// File-browser uploads, owned by the module rather than the page (like
// downloads.ts), so a big one keeps going while the user reads a chat. The
// files screen shows progress from here. Closing or reloading the tab does end
// them, so the browser asks first.
import { notifications } from "@mantine/notifications";
import { useSyncExternalStore } from "react";
import { login } from "@/app/login";
import { queryClient } from "@/app/queries";
import { absPath, UPLOAD_CHUNK, uploadFile, type FileRpc } from "@/lib/sync/files";
import { Store } from "@/lib/sync/store";
import { keepAwake } from "./wakeLock";

export interface Upload {
  id: string;
  sessionId: string;
  name: string;
  /** Absolute destination folder. */
  dir: string;
  size: number;
  done: number;
  abort: AbortController;
}

const running = new Store<readonly Upload[]>([]);
const warn = (e: BeforeUnloadEvent) => e.preventDefault();

running.subscribe(() => {
  const all = running.get();
  keepAwake("uploads", all.some((u) => u.size > UPLOAD_CHUNK));
  // Only while needed: the listener alone keeps a page out of the back/forward cache.
  if (all.length) window.addEventListener("beforeunload", warn);
  else window.removeEventListener("beforeunload", warn);
});

// Forgetting this device takes the account's socket with it.
login.state.subscribe(() => {
  if (login.state.get().status !== "linked") running.get().forEach(cancelUpload);
});

/** Running and waiting uploads of one session, oldest first. */
export function useUploads(sessionId: string): Upload[] {
  return useSyncExternalStore(running.subscribe, running.get).filter((u) => u.sessionId === sessionId);
}

const remove = (id: string) => running.update((all) => all.filter((u) => u.id !== id));

/** Leaves the list at once; chunks in flight finish and the temp file is removed. */
export function cancelUpload(u: Upload): void {
  u.abort.abort();
  remove(u.id);
}

/** Uploads one batch into `dir`, a file at a time; `replace` names may overwrite. */
export async function startUploads(rpc: FileRpc, sessionId: string, files: readonly File[], dir: string, replace: ReadonlySet<string>): Promise<void> {
  const batch = files.map((file) => ({
    file,
    u: { id: crypto.randomUUID(), sessionId, name: file.name, dir, size: file.size, done: 0, abort: new AbortController() } satisfies Upload,
  }));
  running.update((all) => [...all, ...batch.map((b) => b.u)]);
  let ok = 0;
  for (const { file, u } of batch) {
    const { signal } = u.abort;
    try {
      if (signal.aborted) continue;
      const onProgress = (done: number) => running.update((all) => all.map((x) => (x.id === u.id ? { ...x, done } : x)));
      await uploadFile(rpc, file, absPath(dir, file.name), { replace: replace.has(file.name), signal, onProgress });
      ok++;
    } catch (err) {
      if (!signal.aborted) notifications.show({ color: "red", title: `Couldn't upload ${u.name}`, message: err instanceof Error ? err.message : String(err) });
    } finally {
      remove(u.id);
      void queryClient.invalidateQueries({ queryKey: ["files", sessionId, dir] });
    }
  }
  if (ok) notifications.show({ message: `Uploaded ${ok} file${ok === 1 ? "" : "s"} to ${dir.split("/").pop() || dir}`, autoClose: 2500 });
}
