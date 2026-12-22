import "@mantine/core/styles.layer.css";
import "@mantine/notifications/styles.layer.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { hasListed, login } from "./app/login";
import { listed, queryClient } from "./app/queries";
import { getOtlpEndpoint, getServerUrl } from "./lib/config";
import { narrowConnectSrc } from "./lib/csp";
import { initTracing } from "./lib/trace/tracer";
import { preloadOverview, router } from "./router";

// Must run before any network access (evaluating the imports opens none).
const otlpEndpoint = getOtlpEndpoint();
narrowConnectSrc(getServerUrl(), otlpEndpoint);
initTracing({
  endpoint: otlpEndpoint,
  serviceName: "happy-web",
  serviceVersion: __HAPPY_BUILD__,
  environment: import.meta.env.MODE,
});

// `happy auth login --method web` opens <webapp>/terminal/connect#key=…, but
// routes live in the hash: move it to #/terminal/connect?key=… (routes/connect.tsx).
if (/\/terminal\/connect\/?$/.test(location.pathname) && location.hash.startsWith("#key=")) {
  history.replaceState(null, "", `${import.meta.env.BASE_URL}#/terminal/connect?${location.hash.slice(1)}`);
}

/** Longest the page keeps the static shell (index.html) up for a cached session
 * list. Past it the app renders without one, e.g. when a wedged IndexedDB
 * holds the credentials or the cache back. */
const FIRST_LIST_MS = 1500;

/** The account comes up first and alongside: rendering an empty sidebar only
 * to fill it moments later costs more than reading the cached list. */
async function start(): Promise<void> {
  const expected = hasListed();
  const account = login.restore().then(() => {
    if (login.state.get().status !== "linked") return;
    preloadOverview();
    if (expected) return listed(queryClient);
  });
  await Promise.race([Promise.all([account, router.load().catch(() => undefined)]), new Promise((r) => setTimeout(r, FIRST_LIST_MS))]);
}

void start().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
