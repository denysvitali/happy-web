// Markdown for decrypted agent text. react-markdown renders to React
// elements (raw HTML is skipped), so nothing reaches innerHTML.
//
// Parsing is the expensive part, so rendered trees are cached by text (LRU):
// a block that scrolls back into the virtualized list, or a list re-render,
// never re-parses unchanged text. A streaming preview is split at stable
// block boundaries; only the open part of its growing tail is parsed on each
// update (markdown-growing.tsx). The highlighter is loaded lazily on first
// fenced block.
import { createContext, memo, use, useEffect, useMemo, useState, type ComponentProps, type ReactElement } from "react";
import renderMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from "react-markdown";
import { Check, ChevronDown, Info, Lightbulb, MessageSquareWarning, OctagonAlert, TriangleAlert, WrapText, type LucideIcon } from "lucide-react";
import { imageType } from "@/lib/sync/files";
import { IconButton } from "@/ui/IconButton";
import remarkGfm from "remark-gfm";
import { remarkAlerts, type AlertKind } from "./markdown-alerts";
import { CodeRest, growingRenderers, GrowingTail, type Transforms } from "./markdown-growing";
import { splitStable } from "./markdown-split";
import { Mermaid } from "./mermaid";
import { SessionFileLink, SessionImage } from "./tools/sessionImage";
import { CopyIcon } from "./primitives";
import { lineCount, lines } from "./text";
import classes from "./chat.module.css";

type Plugin = NonNullable<Options["rehypePlugins"]>[number];
let highlight: Plugin | null = null;
let loading: Promise<void> | null = null;
const waiters = new Set<() => void>();

function loadHighlight(): void {
  loading ??= import("rehype-highlight").then((m) => {
    // One highlighter for every parse: the plugin registers all its languages each time it is set up.
    const transform = m.default({ detect: false });
    highlight = () => transform;
    for (const w of waiters) w();
  });
}

function useHighlight(enabled: boolean): Plugin | null {
  const [, force] = useState(0);
  useEffect(() => {
    if (!enabled || highlight) return;
    const w = () => force((n) => n + 1);
    waiters.add(w);
    loadHighlight();
    return () => void waiters.delete(w);
  }, [enabled]);
  return enabled ? highlight : null;
}

// ---- components --------------------------------------------------------------

interface HNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
}

const hText = (n: HNode): string => (n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(hText).join(""));

/** Past this many lines a code block is clipped (with a fade) until opened. */
const CODE_LINES = 20;
const CODE_SHOWN = 16; // keep in step with .codeBody[data-clipped] max-height

function CodeBlock({ node, children, growing, ...rest }: ComponentProps<"pre"> & ExtraProps & { growing?: boolean }) {
  const [wrap, setWrap] = useState(false);
  const [open, setOpen] = useState(false);
  const h = node as unknown as HNode | undefined;
  const code = h?.children?.find((c) => c.type === "element" && c.tagName === "code");
  const cls = code?.properties?.className;
  const lang = (Array.isArray(cls) ? cls : [])
    .map(String)
    .find((c) => c.startsWith("language-"))
    ?.slice(9);
  const text = ((h ? hText(h) : "") + use(CodeRest)).replace(/\n$/, "");
  const n = lineCount(text);
  const long = n > CODE_LINES;
  const source = (
    <div className={classes.code}>
      <div className={classes.codeHead}>
        <span className={classes.codeLang}>{lang}</span>
        <span className={classes.codeTools}>
          <IconButton
            label={wrap ? "Scroll long lines" : "Wrap long lines"}
            size="sm"
            className={classes.reveal}
            aria-pressed={wrap}
            icon={<WrapText size={14} strokeWidth={1.9} />}
            onClick={() => setWrap((w) => !w)}
          />
          <CopyIcon text={text} label="Copy code" reveal />
        </span>
      </div>
      <div className={classes.codeBody} data-clipped={(long && !open) || undefined}>
        <pre {...rest} data-wrap={wrap || undefined}>
          {children}
        </pre>
      </div>
      {long && (
        <button type="button" className={classes.codeMore} aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : `Show ${lines(n - CODE_SHOWN)} more`}
          <ChevronDown size={13} strokeWidth={2.5} data-open={open || undefined} />
        </button>
      )}
    </div>
  );
  return !growing && lang?.toLowerCase() === "mermaid" ? <Mermaid key={text} text={text}>{source}</Mermaid> : source;
}

const ALERT: Record<AlertKind, [string, LucideIcon]> = {
  note: ["Note", Info],
  tip: ["Tip", Lightbulb],
  important: ["Important", MessageSquareWarning],
  warning: ["Warning", TriangleAlert],
  caution: ["Caution", OctagonAlert],
};

function Div({ node: _node, children, ...p }: ComponentProps<"div"> & ExtraProps & { "data-alert"?: AlertKind }) {
  const kind = p["data-alert"];
  const alert = kind && ALERT[kind];
  if (!alert) return <div {...p}>{children}</div>;
  const [title, Icon] = alert;
  return (
    <div {...p} className={classes.alert} role="note">
      <p className={classes.alertTitle}>
        <Icon size={15} strokeWidth={2.2} aria-hidden />
        {title}
      </p>
      {children}
    </div>
  );
}

// Only our custom renderers consume sandbox URLs. Never forward them to the DOM.
const urlTransform: Options["urlTransform"] = (url, key, node) =>
  url.startsWith("sandbox:/") && ((node.tagName === "img" && key === "src") || (node.tagName === "a" && key === "href"))
    ? url
    : defaultUrlTransform(url);

function sandboxPath(src: string): string | undefined {
  try {
    const path = decodeURIComponent(src.slice("sandbox:".length).split(/[?#]/, 1)[0]!);
    // The file RPC reads one absolute path per line from stdin.
    if (path.startsWith("//") || /[\\\p{Cc}]/u.test(path) || path.split("/").includes("..")) return;
    if (!path.endsWith("/")) return path;
  } catch {
    // Malformed percent encoding. Show the label.
  }
}

// Cached Markdown trees are shared by text. Only a published agent reply
// can read a file, and a new reply may have overwritten the same path.
const ReplyKey = createContext<string | undefined>(undefined);

const components: Components = {
  img: function MarkdownImage({ node: _node, src, alt, ...p }) {
    const replyKey = use(ReplyKey);
    if (typeof src !== "string" || !src) return alt;
    if (!src.startsWith("sandbox:/")) return <img {...p} src={src} alt={alt ?? ""} />;
    const path = sandboxPath(src);
    if (!path || typeof imageType(path) !== "string") return alt;
    const label = alt || path.slice(path.lastIndexOf("/") + 1);
    return replyKey ? <SessionImage path={path} inline={{ alt: label, replyKey }} /> : label;
  },
  div: Div,
  a: function MarkdownLink({ node: _node, href, children, ...p }) {
    const replyKey = use(ReplyKey);
    if (!href?.startsWith("sandbox:/")) return <a {...p} href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>;
    const path = sandboxPath(href);
    if (!replyKey || !path) return children;
    return <SessionFileLink key={path} path={path} replyKey={replyKey}>{children}</SessionFileLink>;
  },
  pre: CodeBlock,
  // GFM task items: a drawn box (native disabled checkboxes ignore accent-color).
  input: ({ node: _node, type, checked }) =>
    type === "checkbox" ? (
      <span className={classes.check} role="img" aria-label={checked ? "Done" : "Not done"} data-checked={checked || undefined}>
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
    ) : null,
  table: ({ node: _node, ...p }) => (
    <div className={classes.tableWrap}>
      <table {...p} />
    </div>
  ),
};
// Leave the open streaming fence as source until the chunk stabilizes.
const growingComponents: Components = { ...components, ...growingRenderers, pre: (p) => <CodeBlock {...p} growing /> };
const remarkPlugins = [remarkGfm, remarkAlerts];
const noRehype: Plugin[] = [];

// ---- cache -------------------------------------------------------------------

const MAX_CACHED = 400;
const caches = [new Map<string, ReactElement>(), new Map<string, ReactElement>()] as const;

function parse(text: string, hl: Plugin | null, renderers = components, { remark, rehype }: Transforms = {}): ReactElement {
  const rehypePlugins = hl ? [hl] : noRehype;
  return renderMarkdown({
    children: text,
    remarkPlugins: remark ? [...remarkPlugins, () => remark] : remarkPlugins,
    rehypePlugins: rehype ? [...rehypePlugins, () => rehype] : rehypePlugins,
    skipHtml: true,
    urlTransform,
    components: renderers,
  });
}

function cached(text: string, hl: Plugin | null): ReactElement {
  const cache = caches[hl ? 1 : 0];
  let el = cache.get(text);
  if (el) {
    cache.delete(text);
  } else {
    el = parse(text, hl);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
  cache.set(text, el);
  return el;
}

/** Parses replies the reader may scroll up to while the browser is idle, in
 * the order given, so that they appear without a pause. Returns how to stop. */
export function parseAhead(texts: readonly string[]): () => void {
  // Safari has no idle callbacks: there a reply is parsed when it is reached.
  if (typeof requestIdleCallback !== "function") return () => {};
  let next = 0;
  const step = (idle: IdleDeadline) => {
    while (next < texts.length && idle.timeRemaining() > 10) {
      const text = texts[next++]!;
      const fence = hasFence(text);
      if (fence && !highlight) loadHighlight(); // left for when it is reached
      else cached(text, fence ? highlight : null);
    }
    if (next < texts.length) id = requestIdleCallback(step);
  };
  let id = requestIdleCallback(step);
  return () => cancelIdleCallback(id);
}

const hasFence = (t: string) => t.includes("```") || t.includes("~~~");

export const Markdown = memo(function Markdown({ text, streaming, replyKey }: { text: string; streaming?: boolean; replyKey?: string }) {
  const hl = useHighlight(hasFence(text));
  return (
    <div className={classes.prose}>
      {streaming ? <Growing text={text} hl={hl} /> : <ReplyKey value={replyKey}>{cached(text, hl)}</ReplyKey>}
    </div>
  );
});

export const growingTail = (hl: Plugin | null): GrowingTail => new GrowingTail((text, transforms) => parse(text, hl, growingComponents, transforms));

function Growing({ text, hl }: { text: string; hl: Plugin | null }) {
  const growing = useMemo(() => growingTail(hl), [hl]);
  const { stable, tail } = splitStable(text);
  return (
    <>
      {stable.map((chunk, i) => (
        <div key={i} className={classes.chunk}>
          {cached(chunk, hl)}
        </div>
      ))}
      <div className={classes.chunk} data-tail>
        {growing.render(tail)}
      </div>
    </>
  );
}
