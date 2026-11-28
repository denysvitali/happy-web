// GitHub alerts: a top-level blockquote opening with `[!NOTE]`, `[!TIP]`,
// `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` becomes a callout
// (https://github.com/orgs/community/discussions/16925). Like GitHub, only
// top-level blockquotes count and the marker is case-insensitive; unlike
// GitHub, text on the marker's own line is kept (agents often write that).
// The blockquote turns into `<div data-alert="note">`; markdown.tsx draws it.

export const ALERTS = ["note", "tip", "important", "warning", "caution"] as const;
export type AlertKind = (typeof ALERTS)[number];

interface MNode {
  type: string;
  value?: string;
  children?: MNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

const MARKER = /^\[!(note|tip|important|warning|caution)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

function toAlert(q: MNode): void {
  const para = q.children?.[0];
  const text = para?.type === "paragraph" ? para.children?.[0] : undefined;
  const m = text?.type === "text" ? MARKER.exec(text.value ?? "") : null;
  if (!para || !text || !m) return;
  text.value = text.value!.slice(m[0].length);
  if (!text.value) para.children!.shift();
  // A soft/hard break left at the front after the marker.
  if (para.children![0]?.type === "break") para.children!.shift();
  if (!para.children!.length) q.children!.shift();
  q.data = { ...q.data, hName: "div", hProperties: { dataAlert: m[1]!.toLowerCase() } };
}

export function remarkAlerts() {
  return (tree: MNode) => {
    for (const n of tree.children ?? []) if (n.type === "blockquote") toAlert(n);
  };
}
