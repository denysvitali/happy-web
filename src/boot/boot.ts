// Runs before the first paint, from its own small file next to boot.css (see
// vite.config.ts): decides what the static shell in index.html looks like while
// the app loads. The build ships it as a classic script, so it imports no code;
// boot.test.ts checks that the localStorage keys are the ones the app writes.
import "../ui/tokens.css";
import "./boot.css";

{
  const root = document.documentElement;
  const read = (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };

  // Mantine sets this too, but only once it renders, and the tokens follow it.
  const picked = read("mantine-color-scheme-value");
  const dark = picked === "dark" || (picked !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  root.setAttribute("data-mantine-color-scheme", dark ? "dark" : "light");

  // Signed out (or the demo, which has no sidebar): the splash. Otherwise the
  // outline of the page about to open: phones show the list only on "list".
  const server = read("happy.listed");
  const { hash } = location;
  if (server && !hash.startsWith("#/components-demo")) {
    root.dataset.boot = /^(#\/?)?(\?|$)/.test(hash) ? "list" : "page";
    if (read("happy.sessions.home") === "1") root.dataset.bootHome = "";
    try {
      const { width, collapsed } = JSON.parse(read("happy.sidebar") ?? "{}") as { width?: unknown; collapsed?: unknown };
      if (collapsed === true) root.dataset.bootRail = "";
      else if (typeof width === "number") root.style.setProperty("--boot-sidebar", `${width}px`);
    } catch {
      // The default width will do.
    }
    // The app talks to it as soon as it runs; the handshakes can happen meanwhile.
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = server;
    link.crossOrigin = "anonymous";
    document.head.append(link);
  }
}
