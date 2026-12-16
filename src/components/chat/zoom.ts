// Zoom and pan for the lightbox image: wheel/trackpad pinch, touch pinch,
// drag to pan, click/tap to toggle, +/-/0 keys. The image keeps its fitted
// layout box; the view is a CSS transform over it (origin at the centre).
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

export interface View {
  s: number;
  x: number;
  y: number;
}
export const FIT: View = { s: 1, x: 0, y: 0 };
export const MAX_SCALE = 8;
const TAP_SCALE = 2.5;
const STEP = 1.5;

/** Keeps the scaled image covering its fitted box, so it never drifts off. */
export function clampView(v: View, w: number, h: number): View {
  const s = Math.min(MAX_SCALE, Math.max(1, v.s));
  const mx = ((s - 1) * w) / 2;
  const my = ((s - 1) * h) / 2;
  return { s, x: Math.min(mx, Math.max(-mx, v.x)), y: Math.min(my, Math.max(-my, v.y)) };
}

/** Scales to `s` keeping the point (px, py), relative to the box centre, still. */
export function zoomAt(v: View, s: number, px: number, py: number, w: number, h: number): View {
  const k = Math.min(MAX_SCALE, Math.max(1, s)) / v.s;
  return clampView({ s: v.s * k, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, w, h);
}

interface Gesture {
  pts: Map<number, { x: number; y: number }>;
  start: View;
  /** Pinch/pan anchor: pointer midpoint and spread when the gesture (re)started. */
  mid: { x: number; y: number };
  dist: number;
  moved: boolean;
}

const centroid = (pts: Gesture["pts"]) => {
  const all = [...pts.values()];
  const x = all.reduce((a, p) => a + p.x, 0) / all.length;
  const y = all.reduce((a, p) => a + p.y, 0) / all.length;
  const [a, b] = all;
  return { x, y, dist: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 };
};

/** `key` resets the view (the shown image). `ref` and `handlers` go on an
 * untransformed frame the size of the fitted image; `view` transforms its child. */
export function useZoom(key: unknown) {
  const [state, setState] = useState({ key, view: FIT, live: false });
  const view = state.key === key ? state.view : FIT;
  const live = state.key === key && state.live;
  const [node, setNode] = useState<HTMLElement | null>(null);
  const g = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);

  const box = () => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  };
  const set = (v: View, isLive = false) => setState({ key, view: v, live: isLive });

  /** Zooms about a client point, or the centre. */
  const zoomTo = (s: number, cx?: number, cy?: number, isLive = false) => {
    const b = box();
    if (!b) return;
    set(zoomAt(view, s, cx === undefined ? 0 : cx - b.cx, cy === undefined ? 0 : cy - b.cy, b.w, b.h), isLive);
  };

  // React's wheel listener is passive; this one must cancel page scroll and pinch-zoom.
  useEffect(() => {
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = node.getBoundingClientRect();
      // Trackpad pinch arrives as ctrl+wheel with small deltas.
      const k = e.ctrlKey ? 0.01 : 0.002;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setState((st) => {
        const v = st.key === key ? st.view : FIT;
        const px = e.clientX - (r.left + r.width / 2);
        const py = e.clientY - (r.top + r.height / 2);
        return { key, view: zoomAt(v, v.s * Math.exp(-dy * k), px, py, r.width, r.height), live: true };
      });
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [node, key]);

  const restart = (cur: Gesture, v: View) => {
    const c = centroid(cur.pts);
    cur.start = v;
    cur.mid = { x: c.x, y: c.y };
    cur.dist = c.dist;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // A pinch ends without a click, so a stale suppression must not eat the next tap.
    if (!g.current) suppressClick.current = false;
    const cur = g.current ?? { pts: new Map(), start: view, mid: { x: 0, y: 0 }, dist: 0, moved: false };
    cur.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    restart(cur, view);
    g.current = cur;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    const cur = g.current;
    if (!cur?.pts.has(e.pointerId)) return;
    cur.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const c = centroid(cur.pts);
    if (!cur.moved && Math.hypot(c.x - cur.mid.x, c.y - cur.mid.y) < 4 && (cur.pts.size < 2 || Math.abs(c.dist - cur.dist) < 4)) return;
    cur.moved = true;
    const b = box();
    if (!b) return;
    // Keep the image point that was under the start midpoint under the current one.
    const { cx: ox, cy: oy } = b;
    const { start } = cur;
    const s = Math.min(MAX_SCALE, Math.max(1, cur.pts.size >= 2 && cur.dist > 0 ? start.s * (c.dist / cur.dist) : start.s));
    const k = s / start.s;
    const x = c.x - ox - (cur.mid.x - ox - start.x) * k;
    const y = c.y - oy - (cur.mid.y - oy - start.y) * k;
    set(clampView({ s, x, y }, b.w, b.h), true);
  };
  const onPointerUp = (e: PointerEvent) => {
    const cur = g.current;
    if (!cur?.pts.delete(e.pointerId)) return;
    if (cur.pts.size) {
      restart(cur, view);
      return;
    }
    g.current = null;
    if (cur.moved) {
      suppressClick.current = true;
      setState((st) => ({ ...st, live: false }));
    }
  };

  /** Click/tap: zoom in where it landed, or back to fit. */
  const onClick = (e: MouseEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (view.s > 1) set(FIT);
    else if (e.detail === 0) zoomTo(TAP_SCALE);
    else zoomTo(TAP_SCALE, e.clientX, e.clientY);
  };

  /** +/- step around the centre of the view, 0 fits. Returns whether it handled the key. */
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    if (e.key === "+" || e.key === "=") zoomIn();
    else if (e.key === "-" || e.key === "_") zoomOut();
    else if (e.key === "0") set(FIT);
    else return false;
    return true;
  };
  const zoomIn = () => zoomTo(view.s * STEP);
  const zoomOut = () => (view.s / STEP <= 1.01 ? set(FIT) : zoomTo(view.s / STEP));

  return {
    view,
    zoomed: view.s > 1,
    /** A gesture is driving the view: no easing. */
    live,
    setFrame: setNode,
    zoomIn,
    zoomOut,
    canZoomIn: view.s < MAX_SCALE,
    onKey,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, onClick },
  };
}
