// Streams big file-browser downloads to the browser's download manager, so
// they never sit in RAM or the origin's storage quota
// (src/lib/sync/streamDownload.ts). Scoped to `dl/` only: it controls no app
// page and caches nothing. Protocol over the MessagePort sent with
// {type: "download", id, name, size}: the worker answers "pull" whenever the
// stream wants a chunk and "cancel" if the download is cancelled; the page
// sends {type: "chunk", bytes}, "end" or "abort". "ping" messages only keep
// the worker alive.
const pending = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.type !== "download" || !e.ports[0]) return;
  const port = e.ports[0];
  const stream = new ReadableStream(
    {
      start(c) {
        port.onmessage = ({ data }) => {
          if (data.type === "chunk") c.enqueue(data.bytes);
          else if (data.type === "end") c.close();
          else if (data.type === "abort") c.error(new Error("download aborted"));
        };
      },
      pull() {
        port.postMessage({ type: "pull" });
      },
      cancel() {
        port.postMessage({ type: "cancel" });
      },
    },
    { highWaterMark: 2 },
  );
  pending.set(d.id, { stream, name: d.name, size: d.size });
  port.postMessage({ type: "ready" });
});

self.addEventListener("fetch", (e) => {
  const m = /\/dl\/([0-9a-f-]{36})\//.exec(new URL(e.request.url).pathname);
  if (!m) return;
  const entry = pending.get(m[1]);
  pending.delete(m[1]);
  if (!entry) return e.respondWith(new Response("This download has expired.", { status: 404 }));
  e.respondWith(
    new Response(entry.stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  );
});
