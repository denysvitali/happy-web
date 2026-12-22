// The open tail of a growing reply: usually one long list, table or code
// block, sent whole on every update. What nothing appended can change (all
// but its newest items, rows or lines) is parsed once and kept; only the rest
// is parsed again. The result is what parsing the whole tail would give,
// except that code past CODE_HEAD lines stays uncoloured until its fence closes.
import { createContext, Fragment, use, type ComponentProps, type ReactElement, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";

/** The parts of mdast and hast nodes read here. */
export interface TreeNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
  spread?: boolean | null;
  checked?: boolean | null;
  start?: number | null;
  position?: { start: { offset?: number | undefined } } | undefined;
}

/** Changes to the source tree and to the element tree of one parse. */
export interface Transforms {
  remark?: (tree: TreeNode) => void;
  rehype?: (tree: TreeNode) => void;
}

/** Parses through the chat's one Markdown pipeline, with `growingRenderers`. */
type Parse = (text: string, transforms?: Transforms) => ReactElement;

/** Parts to have in hand before settling them is worth a parse of its own. */
const BATCH = 8;
/** The newest parts stay open: the last line can still turn into something else. */
const OPEN = 2;
/** Lines a growing code block has highlighted; a clipped one shows fewer. */
export const CODE_HEAD = 40;

/** Not worth following: definitions and footnotes reach across blocks, the
 * characters change offsets or lines. */
const PLAIN = /^ {0,3}\[[^\]]+\]:|\[\^|[\r\0\uFEFF]/m;
const FENCE = /^(`{3,}|~{3,})/;

const Settled = createContext<ReactNode>(null);
/** The lines of a growing code block that its parsed element lacks. */
export const CodeRest = createContext("");

/** Where the settled part goes. Markdown text cannot name the element: raw HTML is skipped. */
const SLOT = "settled-part";
function Slot() {
  return use(Settled);
}

function Code({ node: _node, children, ...p }: ComponentProps<"code"> & ExtraProps) {
  const rest = use(CodeRest);
  return (
    <code {...p}>
      {children}
      {rest}
    </code>
  );
}

export const growingRenderers = { [SLOT]: Slot, code: Code };

interface Chunk {
  text: string;
  el?: ReactElement;
  loose?: boolean;
}

/** An open block, and what it has settled so far. */
interface Open {
  kind: "list" | "table" | "code";
  /** The tail up to the open part. */
  text: string;
  /** The finished blocks above this one. */
  above: ReactElement | undefined;
  /** Items, rows, or a code block's first lines. */
  chunks: readonly Chunk[];
  /** A table's header lines: no row parses without them. */
  head: string;
  /** Blank lines in or between settled items: every item then holds paragraphs. */
  loose: boolean;
  tasks: boolean;
  start: number | null | undefined;
}

export class GrowingTail {
  private open: Open | undefined;

  constructor(private readonly parse: Parse) {}

  render(text: string): ReactElement {
    if (PLAIN.test(text)) return this.parse(text);
    if (this.open && !text.startsWith(this.open.text)) this.open = undefined;
    return this.open?.kind === "code" ? this.code(this.open, text) : this.list(this.open, text);
  }

  /** Parses the open part with the settled one in front, then settles what is
   * ready for the next update. */
  private list(o: Open | undefined, text: string): ReactElement {
    const source = o ? o.head + text.slice(o.text.length) : text;
    let blocks: TreeNode[] = [];
    let loose = false;
    const el = this.parse(source, {
      remark: (tree) => {
        blocks = tree.children ?? [];
        const list = blocks[0];
        if (o?.kind !== "list" || !list) return;
        loose = o.loose || !!list.spread || list.children!.some((i) => i.spread);
        list.spread = loose;
        list.start = o.start;
      },
      rehype: (tree) => {
        const block = tree.children?.find((c) => c.type === "element");
        if (!o || !block) return;
        if (o.tasks) block.properties = { ...block.properties, className: ["contains-task-list"] };
        partsOf(block)!.splice(1, 0, { type: "element", tagName: SLOT, properties: {}, children: [] });
      },
    });
    // Once something follows the open block, it has stopped growing.
    if (blocks.length > 0 && (!o || blocks.length === 1)) this.settle(o, blocks.at(-1)!, text, source);
    if (!o) return el;
    return below(
      o.above,
      <Settled value={o.chunks.map((c, i) => <Fragment key={i}>{this.chunk(o, c, loose)}{o.kind === "list" && "\n"}</Fragment>)}>{el}</Settled>,
    );
  }

  private settle(o: Open | undefined, block: TreeNode, text: string, source: string): void {
    const at = lineStart(source, block);
    const above = () => (o ? o.above : at > 0 ? this.parse(source.slice(0, at)) : undefined);
    if (block.type === "code") {
      if (o || !FENCE.test(source.slice(at))) return;
      const end = nthLine(source, at, CODE_HEAD + 1);
      if (nthLine(source, end, BATCH) < 0 || closed(source.slice(at))) return;
      this.open = { kind: "code", text: text.slice(0, end), above: above(), chunks: [{ text: source.slice(at, end) }], head: "", loose: false, tasks: false, start: null };
      return;
    }
    if (block.type !== "list" && block.type !== "table") return;
    const parts = block.type === "list" ? block.children! : block.children!.slice(1); // a table's first row is its header
    const done = parts.slice(0, -OPEN);
    if (done.length < BATCH) return;
    const from = lineStart(source, parts[0]!);
    const to = lineStart(source, parts[done.length]!);
    this.open = {
      kind: block.type,
      text: text.slice(0, text.length - (source.length - to)),
      above: above(),
      chunks: [...(o?.chunks ?? []), { text: source.slice(from, to) }],
      head: o?.head ?? (block.type === "table" ? source.slice(at, from) : ""),
      loose: !!o?.loose || done.some((p, i) => p.spread || /\n[ \t]*\n$/.test(source.slice(lineStart(source, p), lineStart(source, parts[i + 1]!)))),
      tasks: !!o?.tasks || done.some((p) => typeof p.checked === "boolean"),
      start: o ? o.start : block.start,
    };
  }

  /** Settled items or rows, without the list or table around them. */
  private chunk(o: Open, c: Chunk, loose: boolean): ReactElement {
    if (!c.el || c.loose !== loose) {
      c.loose = loose;
      c.el = this.parse(o.head + c.text, {
        remark: (tree) => {
          if (o.kind === "list") tree.children![0]!.spread = loose;
        },
        rehype: (tree) => {
          const parts = partsOf(tree.children!.find((n) => n.type === "element")!)!;
          tree.children = o.kind === "list" ? parts.slice(1, -1) : parts.filter((n) => n.type === "element"); // tables drop the newlines
        },
      });
    }
    return c.el;
  }

  private code(o: Open, text: string): ReactElement {
    const first = o.chunks[0]!;
    const rest = text.slice(o.text.length);
    if (closed(first.text + rest)) return this.parse(text);
    first.el ??= this.parse(first.text);
    return below(o.above, <CodeRest value={rest.replace(/\n$/, "") + "\n"}>{first.el}</CodeRest>);
  }
}

/** Keyed, so the open block keeps its place whether or not anything is above it. */
const below = (above: ReactElement | undefined, el: ReactElement): ReactElement => (
  <>
    {above && <Fragment key="above">{above}{"\n"}</Fragment>}
    <Fragment key="open">{el}</Fragment>
  </>
);

/** The children of a list, or of a table's body: parts with newlines around them. */
const partsOf = (block: TreeNode): TreeNode[] | undefined => (block.tagName === "table" ? block.children?.find((c) => c.tagName === "tbody") : block)?.children;

const lineStart = (text: string, n: TreeNode): number => text.lastIndexOf("\n", n.position!.start.offset! - 1) + 1;

/** Where the `n`th line after `from` starts, -1 if the text ends before. */
function nthLine(text: string, from: number, n: number): number {
  for (; n > 0 && from >= 0; n--) from = text.indexOf("\n", from) + 1 || -1;
  return from;
}

/** Whether the fenced block that opens `text` also ends in it. */
function closed(text: string): boolean {
  const fence = FENCE.exec(text)![1]!;
  return new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\n|$)`).test(text);
}
