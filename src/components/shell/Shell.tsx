import { Outlet, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useSessionViews } from "@/components/sessions/useSessionViews";
import { ConnectionBanner } from "./ConnectionBanner";
import { OpenPalette, useCompact } from "./nav";
import { Sidebar } from "./Sidebar";
import { SidebarResizer } from "./SidebarResizer";
import { useSidebarLayout } from "./sidebarLayout";
import { UpdatePrompt } from "./UpdatePrompt";
import classes from "./shell.module.css";

/** Fetches the chat's code once the list is up and the browser is idle, so the
 * first session opened does not wait for it. */
function usePreloadChat() {
  const listed = useSessionViews((s) => s.loaded);
  useEffect(() => {
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    if (!listed || connection?.saveData) return;
    // A failed load is retried by opening a chat.
    const load = () => void import("@/routes/chat").catch(() => undefined);
    if (!("requestIdleCallback" in window)) {
      const t = setTimeout(load, 1000);
      return () => clearTimeout(t);
    }
    const id = requestIdleCallback(load, { timeout: 5000 });
    return () => cancelIdleCallback(id);
  }, [listed]);
}

/**
 * Split view on wide screens: the sidebar is resizable and folds to an icon
 * rail (`sidebarLayout.ts`). On phones a push stack: "/" is the session
 * list (the sidebar, full screen) and a session shows only its pane, whose
 * header carries a `NavButton` back to the list. Both panes stay mounted and
 * `data-pane` drives the slide (CSS transitions, so it is interruptible); the
 * list keeps its scroll position underneath.
 */
export function Shell() {
  // Phones push every page but the list (a session, the Inbox, …).
  const inSession = useRouterState({ select: (s) => s.location.pathname !== "/" });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const showPalette = useCallback(() => setPaletteOpen(true), []);
  const compact = useCompact();
  const layout = useSidebarLayout();
  const rail = layout.collapsed && !compact;
  const rootRef = useRef<HTMLDivElement>(null);
  usePreloadChat();
  const pane = inSession ? "detail" : "list";
  // A CSSOM custom property, not a style attribute, so CSP allows it.
  const style = { "--happy-sidebar-width": `${layout.width}px` } as CSSProperties;
  return (
    <div ref={rootRef} className={classes.root} data-pane={pane} data-sidebar={rail ? "rail" : undefined} style={style}>
      <ConnectionBanner />
      <aside className={classes.sidebar} aria-label="Sessions sidebar">
        <Sidebar rail={rail} hidden={compact && inSession} paletteOpen={paletteOpen} setPaletteOpen={setPaletteOpen} />
        {!compact && <SidebarResizer rootRef={rootRef} />}
      </aside>
      {/* Phones never see the overview: the list is home there. */}
      <main className={classes.main}>
        <OpenPalette value={showPalette}>{compact && !inSession ? null : <Outlet />}</OpenPalette>
      </main>
      <UpdatePrompt />
    </div>
  );
}
