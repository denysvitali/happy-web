import "@mantine/core/styles.layer.css";
import "@mantine/notifications/styles.layer.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { hasListed, login } from "./app/login";
import { queryClient, rowsReady } from "./app/queries";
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

/** Longest to wait for the stored credentials (a wedged IndexedDB) before showing the splash. */
const SIGN_IN_MS = 1500;
/** Longest to wait for cached sessions once signed in: when they make it into
 * the first render that is cheaper than two, and nobody notices the wait. The
 * toolbar works without them. */
const LIST_MS = 100;

const atMost = (ms: number, p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

/** What the first render needs: the account, open, and the page's route. Until
 * then the static shell in index.html stays up. */
async function start(): Promise<void> {
  const account = login.restore().then(async () => {
    const state = login.state.get();
    if (state.status !== "linked") return;
    preloadOverview();
    if (hasListed()) await atMost(LIST_MS, rowsReady(queryClient, state.account));
  });
  await Promise.all([atMost(SIGN_IN_MS, account), router.load().catch(() => undefined)]);
}

void start().finally(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
