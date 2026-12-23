// A screen wake lock while long transfers run: a phone that turns its screen
// off freezes the tab and starves them.
const busy = new Set<string>();
let lock: WakeLockSentinel | undefined;
let locking = false;

/** `who` needs the screen on, or no longer does. */
export function keepAwake(who: string, want: boolean): void {
  if (want) busy.add(who);
  else busy.delete(who);
  void sync();
}

async function sync(): Promise<void> {
  if (!busy.size) {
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
    // denied (battery saver) or unsupported: transfers still run
  } finally {
    locking = false;
  }
  if (!busy.size) void sync(); // the last one ended while the lock was being taken
}

// The browser drops the lock whenever the page is hidden: re-take it on return.
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => void sync());
