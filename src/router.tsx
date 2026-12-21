import { createHashHistory, createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useAuth } from "@/app/auth";
import { BrandMark } from "@/components/brand";
import { Shell } from "@/components/shell/Shell";
import shell from "@/components/shell/shell.module.css";
import { HomeScreen } from "@/routes/home";
import { NotFoundScreen } from "@/routes/not-found";

// Seen once per browser; its QR encoder should not weigh on every start.
const LinkScreen = lazy(() => import("@/routes/link").then((m) => ({ default: m.LinkScreen })));

const splash = (
  <div className={shell.splash} aria-busy="true" aria-label="Loading">
    <BrandMark size={44} />
  </div>
);

function Gate() {
  const { state } = useAuth();
  if (state.status === "loading") return splash;
  if (state.status === "unlinked")
    return (
      <Suspense fallback={splash}>
        <LinkScreen note={state.note} />
      </Suspense>
    );
  return <Shell />;
}

const rootRoute = createRootRoute({ component: Outlet });
const authed = createRoute({ getParentRoute: () => rootRoute, id: "authed", component: Gate });
const home = createRoute({ getParentRoute: () => authed, path: "/", component: HomeScreen });
const chat = createRoute({
  getParentRoute: () => authed,
  path: "/s/$sessionId",
  component: lazyRouteComponent(() => import("@/routes/chat"), "ChatScreen"),
});
const agent = createRoute({
  getParentRoute: () => authed,
  path: "/s/$sessionId/agent/$toolId",
  component: lazyRouteComponent(() => import("@/routes/agent"), "AgentScreen"),
});
const files = createRoute({
  getParentRoute: () => authed,
  path: "/s/$sessionId/files",
  validateSearch: (s: Record<string, unknown>): { path: string } => ({ path: typeof s.path === "string" ? s.path : "" }),
  component: lazyRouteComponent(() => import("@/routes/files"), "FilesScreen"),
});
const review = createRoute({
  getParentRoute: () => authed,
  path: "/s/$sessionId/review",
  component: lazyRouteComponent(() => import("@/routes/review"), "ReviewScreen"),
});
const inbox = createRoute({
  getParentRoute: () => authed,
  path: "/inbox",
  component: lazyRouteComponent(() => import("@/routes/inbox"), "InboxScreen"),
});
const inboxMessage = createRoute({
  getParentRoute: () => authed,
  path: "/inbox/$inboxSession/$inboxMessage",
  component: lazyRouteComponent(() => import("@/routes/inbox"), "InboxScreen"),
});
const connect = createRoute({
  getParentRoute: () => authed,
  path: "/terminal/connect",
  validateSearch: (s: Record<string, unknown>): { key?: string } => (typeof s.key === "string" ? { key: s.key } : {}),
  component: lazyRouteComponent(() => import("@/routes/connect"), "ConnectScreen"),
});
const demo = createRoute({
  getParentRoute: () => rootRoute,
  path: "/components-demo",
  component: lazyRouteComponent(() => import("@/routes/demo"), "DemoScreen"),
});

export const router = createRouter({
  routeTree: rootRoute.addChildren([authed.addChildren([home, chat, agent, files, review, inbox, inboxMessage, connect]), demo]),
  defaultNotFoundComponent: NotFoundScreen,
  history: createHashHistory(),
  defaultPreload: false,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
