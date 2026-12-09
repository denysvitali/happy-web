// Page side of public/download-sw.js: big downloads stream through a service
// worker into the browser's own download manager, so they never sit in RAM
// or count against the origin's storage quota (Android's is roughly the free
// space, and a spool would need the space twice). Chunks are fed strictly in
// order and only when the stream pulls, so at most a few are in memory.
import type { Sink } from "./files";

const BASE = import.meta.env.BASE_URL;
/** No pull within this long: the browser didn't start the download. */
const START_TIMEOUT = 15_000;
const PING_EVERY = 10_000;

let worker: Promise<ServiceWorker | undefined> | undefined;

function waitActive(sw: ServiceWorker): Promise<ServiceWorker> {
  if (sw.state === "activated") return Promise.resolve(sw);
  return new Promise((resolve, reject) => {
    sw.addEventListener("statechange", () => {
      if (sw.state === "activated") resolve(sw);
      else if (sw.state === "redundant") reject(new Error("download worker failed to install"));
    });
  });
}

/** The registered download worker, or undefined where streaming downloads
 * can't work: no service workers, or Safari (WebKit doesn't hand streamed
 * service-worker responses to its download UI). */
function downloadWorker(): Promise<ServiceWorker | undefined> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !globalThis.isSecureContext || /^Apple/.test(navigator.vendor)) {
    return Promise.resolve(undefined);
  }
  return (worker ??= navigator.serviceWorker
    .register(`${BASE}download-sw.js`, { scope: `${BASE}dl/` })
    .then((reg) => {
      const sw = reg.active ?? reg.waiting ?? reg.installing;
      return sw ? waitActive(sw) : undefined;
    })
    .catch(() => {
      worker = undefined; // retry next time
      return undefined;
    }));
}

/** A sink streaming to a browser download named `name`, or undefined if the
 * browser can't do it (the caller falls back to a Blob). */
export async function streamSink(name: string, size: number): Promise<Sink<void> | undefined> {
  const sw = await downloadWorker();
  if (!sw) return undefined;
  const id = crypto.randomUUID();
  const { port1: port, port2 } = new MessageChannel();
  let credits = 0;
  let wake: (() => void) | undefined;
  let cancelled = false;
  let failed = false;
  let started!: () => void;
  const start = new Promise<void>((r) => (started = r));
  port.onmessage = ({ data }: MessageEvent<{ type: string }>) => {
    if (data.type === "pull") {
      credits++;
      started();
    } else if (data.type === "cancel") {
      cancelled = true;
    } else return;
    wake?.();
    wake = undefined;
  };
  const ready = new Promise<void>((resolve) => {
    const onReady = ({ data }: MessageEvent<{ type: string }>) => data.type === "ready" && resolve();
    port.addEventListener("message", onReady, { once: true });
  });
  port.start();
  sw.postMessage({ type: "download", id, name, size }, [port2]);
  await ready;

  // Navigating a hidden frame to the worker's URL starts the download.
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = `${BASE}dl/${id}/${encodeURIComponent(name)}`;
  document.body.append(frame);
  const ping = setInterval(() => sw.postMessage({ type: "ping" }), PING_EVERY);
  const close = () => {
    clearInterval(ping);
    // Removing the frame right away can cancel the download on some browsers.
    setTimeout(() => frame.remove(), 60_000);
    port.close();
  };
  const timedOut = await Promise.race([start.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), START_TIMEOUT))]);
  if (timedOut) {
    port.postMessage({ type: "abort" });
    clearInterval(ping);
    frame.remove();
    port.close();
    return undefined;
  }

  // Chunks arrive out of order from parallel workers; each waits for its turn
  // and for the stream to ask for more.
  let next = 0;
  const turns = new Map<number, () => void>();
  const waitFor = (cond: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => (cond() ? resolve() : (wake = check));
      check();
    });
  return {
    write: async (i, bytes) => {
      if (i !== next) await new Promise<void>((r) => turns.set(i, r));
      if (failed) throw new Error("download failed");
      await waitFor(() => credits > 0 || cancelled || failed);
      if (cancelled) throw new Error("download cancelled in the browser");
      if (failed) throw new Error("download failed");
      credits--;
      port.postMessage({ type: "chunk", bytes }, [bytes.buffer]);
      next++;
      turns.get(next)?.();
      turns.delete(next);
    },
    fail: () => {
      failed = true;
      turns.forEach((r) => r());
      turns.clear();
      wake?.();
      wake = undefined;
    },
    finish: async () => {
      port.postMessage({ type: "end" });
      close();
    },
    discard: async () => {
      port.postMessage({ type: "abort" });
      close();
    },
  };
}
