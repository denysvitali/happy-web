import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vitest/config";

// The static CSP allows only https/wss connections; at startup the app adds a
// second, narrower policy for the configured server origin (src/lib/csp.ts).
// The dev server styles pages with inline <style> elements; this nonce, which no
// build carries, lets those through and still blocks any the app itself adds.
const DEV_NONCE = "vite-dev";

function csp(dev: boolean): Plugin {
  const connect = dev ? "'self' ws: wss: http: https:" : "'self' https: wss:";
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    dev ? `style-src 'self' 'nonce-${DEV_NONCE}'` : "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "happy-csp",
    transformIndexHtml: (html) => html.replace("%HAPPY_CSP%", policy),
  };
}

// The static shell in index.html (src/boot/): its script and stylesheet are
// small files that load ahead of everything else, and the app's CSS moves below
// the shell, so the shell paints while the app is still downloading. (Module
// scripts wait for stylesheets, so the app never renders unstyled.)
function boot(): Plugin {
  let base = "/";
  return {
    name: "happy-boot",
    configResolved: (config) => void (base = config.base),
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        if (!bundle) return [{ tag: "script", attrs: { type: "module", src: `${base}src/boot/boot.ts` }, injectTo: "head-prepend" }];
        const js = Object.values(bundle).find((f) => f.type === "chunk" && f.name === "boot");
        if (js?.type !== "chunk") throw new Error("the boot script is missing from the bundle");
        // It runs as a classic script, which cannot import or export.
        if (js.imports.length || js.exports.length) throw new Error(`src/boot/boot.ts must stay self-contained, but it imports ${js.imports.join(", ")} and exports ${js.exports.join(", ")}`);
        const css = [...(js.viteMetadata?.importedCss ?? [])];
        const app: string[] = [];
        const rest = html.replace(/\s*<link rel="stylesheet"[^>]*>/g, (tag) => (app.push(tag.trim()), ""));
        if (!css.length || !app.length) throw new Error("the boot or app stylesheet is missing from the bundle");
        const head = [...css.map((f) => `<link rel="stylesheet" href="${base}${f}">`), `<script src="${base}${js.fileName}"></script>`];
        return rest.replace(/(\s*)<title>/, (_, nl: string) => `${head.map((t) => nl + t).join("")}${nl}<title>`).replace("</body>", `  ${app.join("\n    ")}\n  </body>`);
      },
    },
  };
}

// One id per build: the commit in CI, else the build time. Baked into the
// bundle and written to version.json, which open tabs poll to offer a reload
// once a newer build is deployed (src/app/version.ts).
const BUILD_ID = process.env.GITHUB_SHA ?? String(Date.now());

function version(): Plugin {
  return {
    name: "happy-version",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ build: BUILD_ID }) });
    },
  };
}

// Static hosts (GitHub Pages) have no SPA fallback, so the page a terminal's
// `happy auth login --method web` opens (<base>terminal/connect) gets its own
// copy of index.html; main.tsx moves the key into the hash route.
function terminalConnect(): Plugin {
  return {
    name: "happy-terminal-connect",
    enforce: "post",
    apply: "build",
    generateBundle(_, bundle) {
      const index = bundle["index.html"];
      if (index?.type !== "asset") throw new Error("index.html missing from the bundle");
      this.emitFile({ type: "asset", fileName: "terminal/connect/index.html", source: index.source });
    },
  };
}

export default defineConfig(({ command }) => ({
  base: process.env.HAPPY_WEB_BASE ?? "/",
  plugins: [react(), csp(command === "serve"), version(), boot(), terminalConnect()],
  html: command === "serve" ? { cspNonce: DEV_NONCE } : {},
  define: { __HAPPY_BUILD__: JSON.stringify(BUILD_ID) },
  // Only a worker imports it, so the dev server would find it late and reload the page mid-attach.
  optimizeDeps: { include: ["libheif-js/libheif-wasm/libheif.js"] },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { index: fileURLToPath(new URL("./index.html", import.meta.url)), boot: fileURLToPath(new URL("./src/boot/boot.ts", import.meta.url)) },
      output: {
        // What every start needs, in three files instead of dozens. Libraries
        // sit apart from our code, so a deploy that only changes the app
        // leaves them in the browser's cache.
        codeSplitting: {
          groups: [
            // Alone in its chunk, or it could not run as a classic script.
            { name: "boot", test: /[\\/]src[\\/]boot[\\/]/, priority: 4 },
            { name: "react", tags: ["$initial"], test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 3 },
            { name: "vendor", tags: ["$initial"], test: /node_modules/, priority: 2 },
            { name: "app", tags: ["$initial"], test: /[\\/]src[\\/](?!main\.tsx)/, priority: 1 },
          ],
        },
      },
    },
  },
  css: { modules: { localsConvention: "camelCaseOnly" } },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node",
  },
}));
