// The initial JS is every script index.html names: the entry plus the chunks
// it statically imports, which Vite lists as modulepreload links.
import { readFileSync } from "node:fs";

const html = readFileSync("dist/index.html", "utf8");
// By file name: hrefs carry the deploy's base path (HAPPY_WEB_BASE).
const files = [...html.matchAll(/(?:src|href)="[^"]*\/(assets\/[^"/]+\.js)"/g)].map((m) => `dist/${m[1]}`);
if (files.length < 2) throw new Error("dist/index.html names no preloaded chunks; is the build output different now?");

export default [{ name: "initial JS (entry and its static imports, soft guardrail)", path: files, limit: "400 KB", gzip: true }];
