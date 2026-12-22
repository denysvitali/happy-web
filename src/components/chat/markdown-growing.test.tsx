// A growing reply keeps the settled part of its tail and parses only the rest.
// However it grows, it must read as if the whole tail had been parsed.
import { MantineProvider } from "@mantine/core";
import { Fragment, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { growingTail } from "./markdown";
import type { GrowingTail } from "./markdown-growing";

const html = (el: ReactElement) => renderToStaticMarkup(<MantineProvider env="test">{el}</MantineProvider>);
/** What a tail nobody has seen growing renders: all of it, parsed at once. */
const whole = (text: string) => html(growingTail(null).render(text));

/** Feeds `text` in steps, comparing every one. */
function grow(text: string, step: () => number, name = ""): GrowingTail {
  const tail = growingTail(null);
  for (let n = 0; n < text.length; ) {
    n = Math.min(text.length, n + step());
    const now = text.slice(0, n);
    expect(html(tail.render(now)), `${name} at ${n}: ${JSON.stringify(now.slice(-60))}`).toBe(whole(now));
  }
  return tail;
}

const rows = (n: number, row: (i: number) => string) => Array.from({ length: n }, (_, i) => row(i)).join("\n");

describe("GrowingTail", () => {
  it.each([
    ["a tight list", rows(40, (i) => `- item \`${i}\` **bold**`)],
    ["a list under its heading line", "Changes:\n" + rows(30, (i) => `* item ${i}\n  more of it\n  - nested`)],
    ["a numbered list from 7", rows(30, (i) => `${i + 7}. item ${i}`)],
    ["a loose list", rows(30, (i) => `${i + 1}. **Item**\n\n   Its text.\n`)],
    ["a list that turns loose late", rows(30, (i) => `- item ${i}`) + "\n\n" + rows(12, (i) => `- item ${i}`)],
    ["a list that turns tight items into tasks", rows(14, (i) => `- item ${i}`) + "\n" + rows(14, (i) => `- [x] item ${i}`)],
    ["tasks first", rows(14, (i) => `- [ ] item ${i}`) + "\n" + rows(14, (i) => `- item ${i}`)],
    ["another list after it", rows(14, (i) => `- item ${i}`) + "\n" + rows(14, (i) => `* item ${i}`)],
    ["a rule after it", rows(14, (i) => `- item ${i}`) + "\n---\nText"],
    ["a table", "Files:\n\n| File | N |\n| :-- | --: |\n" + rows(30, (i) => `| \`a${i}.ts\` | ${i} |`)],
    ["a table under a line of text", "Files:\n| File | N |\n|---|---|\n" + rows(30, (i) => `| a${i} | ${i} | extra |`) + "\nnot a row"],
    ["code", "Run:\n```ts\n" + rows(90, (i) => (i % 9 ? `const a${i} = "<b>";` : "")) + "\n```\nDone"],
    ["code in longer fences", "~~~~\n" + rows(90, (i) => (i % 9 ? `line ${i}` : "~~~")) + "\n~~~~"],
  ])("shows %s as a whole parse would", (name, text) => {
    for (const size of [11, 60]) grow(text, () => size, name);
  }, 60_000);

  it("shows random Markdown as a whole parse would", () => {
    const lines = ["- a", "- b `c`", "- [ ] t", "- [x] t", "  - n", "  more", "   deep", "", "", "* x", "1. o", "2. o", "3) o", "text", "# H", "---", "-", "> q", "  > q", "```", "  ```", "    code", "~~~", "| a | b |", "|---|---|", "| 1 | 2 |", "|", "<b>", "</b>", "- ", "-\ta", " - s", "[a]: b", "\\", "==="];
    for (let seed = 1; seed <= 40; seed++) {
      let s = seed;
      const upTo = (n: number) => (s = (s * 48271) % 2147483647) % n;
      // Mostly more of the same, so that lists and tables get long enough to settle.
      const [often, second] = [["- a", "- [x] t", "1. o", "| 1 | 2 |", "- b\n"][upTo(5)]!, lines[upTo(lines.length)]!];
      const start = often.startsWith("|") ? "| a | b |\n|---|---|\n" : "";
      const text = start + rows(36, () => (upTo(20) > 0 ? often : upTo(2) ? second : lines[upTo(lines.length)]!));
      grow(text, () => 1 + upTo(40), `seed ${seed}`);
    }
  }, 60_000);

  it("starts over when the text is another one", () => {
    const tail = grow(rows(30, (i) => `- item ${i}`), () => 20);
    for (const text of ["- other", rows(30, (i) => `- else ${i}`), "Text"]) expect(html(tail.render(text))).toBe(whole(text));
  });

  it("parses settled items, rows and lines once", () => {
    const reused = (text: string, more: string) => {
      const tail = growingTail(null);
      tail.render(text);
      const before = elements(tail.render(text));
      const after = elements(tail.render(text + more));
      return [...after].filter((e) => before.has(e)).length / before.size;
    };
    expect(reused(rows(100, (i) => `- item ${i}`), " more\n- next")).toBeGreaterThan(0.8);
    expect(reused("| a |\n|---|\n" + rows(100, (i) => `| ${i} |`), "\n| next |")).toBeGreaterThan(0.8);
    expect(reused("```ts\n" + rows(100, (i) => `line ${i}`), "\nnext")).toBeGreaterThan(0.4);
  });
});

/** Every element in a rendering, by identity: React skips the ones it has seen. */
function elements(node: ReactNode, into = new Set<ReactElement>()): Set<ReactElement> {
  if (Array.isArray(node)) for (const n of node as ReactNode[]) elements(n, into);
  else if (isValidElement<{ children?: ReactNode; value?: ReactNode }>(node)) {
    if (node.type !== Fragment) into.add(node);
    elements(node.props.children, into);
    if (typeof node.props.value === "object") elements(node.props.value, into);
  }
  return into;
}
