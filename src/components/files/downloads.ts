// File-browser downloads, owned by the module rather than the page, so a
// multi-GB download keeps going while the user reads another chat. The files
// screen shows progress from here; the browser's own download UI shows the
// streamed ones too. A screen wake lock is held while any big one runs, since
// a phone that turns its screen off freezes the tab and starves the stream.
import { notifications } from "@mantine/notifications";
import { useSyncExternalStore } from "react";
import { downloadFile, SPOOL_FROM, type FileRpc } from "@/lib/sync/files";

export interface Download {
  done: number;
  size: number;
  abort: AbortController;
}

export const percent = (d: Download) => (d.size ? Math.floor((d.done / d.size) * 100) : 0);

let all: ReadonlyMap<string, Download> = new Map();
const listeners = new Set<() => void>();
const key = (sessionId: string, path: string) => `${sessionId}\n${path}`;

function set(k: string, d: Download | undefined) {
  const next = new Map(all);
  if (d) next.set(k, d);
  else next.delete(k);
  all = next;
  listeners.forEach((l) => l());
  void syncWakeLock();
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

let lock: WakeLockSentinel | undefined;
let locking = false;

/** Holds a screen wake lock while a big download runs; the browser drops it
 * whenever the page is hidden, so it is re-taken on return. */
async function syncWakeLock(): Promise<void> {
  const want = [...all.values()].some((d) => d.size >= SPOOL_FROM);
  if (!want) {
    const l = lock;
    lock = undefined;
    await l?.release().catch(() => undefined);
    return;
  }
  if ((lock && !lock.released) || locking || document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
  locking = true;
  try {
    lock = await navigator.wakeLock.request("screen");
  } catch {
    // denied (battery saver) or unsupported: downloads still run
  } finally {
    locking = false;
  }
}

if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => void syncWakeLock());
