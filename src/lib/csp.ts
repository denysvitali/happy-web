// Adds a second CSP meta that narrows connect-src to the configured server
// (and optional OTLP trace collector). Browsers enforce every policy, so the
// effective connect-src is the intersection with the static `https: wss:`
// policy in index.html. It must run before anything opens a connection.
export function narrowConnectSrc(serverUrl: string, otlpUrl = ""): void {
  if (!serverUrl) return;
  const u = new URL(serverUrl);
  const ws = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`;
  // 'self': the app's own version.json (update check).
  const sources = ["'self'", u.origin, ws];
  if (otlpUrl) {
    const otlpOrigin = new URL(otlpUrl).origin;
    if (!sources.includes(otlpOrigin)) sources.push(otlpOrigin);
  }
  if (import.meta.env.DEV) sources.push("ws:");
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = `connect-src ${sources.join(" ")}`;
  document.head.prepend(meta);
}
