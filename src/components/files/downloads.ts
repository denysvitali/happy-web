// File-browser downloads, owned by the module rather than the page, so a
// multi-GB download keeps going while the user reads another chat. The files
// screen shows progress from here; the browser's own download UI shows the
// streamed ones too.
import { notifications } from "@mantine/notifications";
import { useSyncExternalStore } from "react";
import { downloadFile, SPOOL_FROM, type FileRpc } from "@/lib/sync/files";
import { keepAwake } from "./wakeLock";

export interface Download {
  done: number;
  size: number;
  abort: AbortController;
}

export const percent = (d: { done: number; size: number }) => (d.size ? Math.floor((d.done / d.size) * 100) : 0);

let all: ReadonlyMap<string, Download> = new Map();
const listeners = new Set<() => void>();
const key = (sessionId: string, path: string) => `${sessionId}\n${path}`;

function set(k: string, d: Download | undefined) {
  const next = new Map(all);
  if (d) next.set(k, d);
  else next.delete(k);
  all = next;
  listeners.forEach((l) => l());
  keepAwake("downloads", [...all.values()].some((d) => d.size >= SPOOL_FROM));
}

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

/** Running downloads of one session, keyed by absolute path. */
export function useDownloads(sessionId: string): ReadonlyMap<string, Download> {
  const snapshot = useSyncExternalStore(subscribe, () => all);
  const prefix = `${sessionId}\n`;
  return new Map([...snapshot].filter(([k]) => k.startsWith(prefix)).map(([k, d]) => [k.slice(prefix.length), d]));
}

/** Starts downloading `path`, or cancels it if it is already running. `size`
 * is only a first guess for the progress: the file may have changed since. */
export function toggleDownload(rpc: FileRpc, sessionId: string, path: string, name: string, size: number): void {
  const k = key(sessionId, path);
  const running = all.get(k);
  if (running) return running.abort.abort();
  const abort = new AbortController();
  set(k, { done: 0, size, abort });
  downloadFile(rpc, path, name, (done, size) => set(k, { done, size, abort }), abort.signal)
    .catch((err: unknown) => {
      if (!abort.signal.aborted) notifications.show({ color: "red", title: `Couldn't download ${name}`, message: err instanceof Error ? err.message : String(err) });
    })
    .finally(() => set(k, undefined));
}
