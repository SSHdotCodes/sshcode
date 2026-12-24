import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { RootRouteErrorView } from "../components/RootRouteErrorView";
import { closeOpenMenus } from "../components/ui/menu";
import { dismissActiveTooltip } from "../components/ui/tooltip";
import { resolveInitialServerAuthGateState } from "../environments/primary";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import type { AppRouter } from "../router";
import { closeChatWindow } from "./chatWindowRole";
import { openInMainWindow } from "./chatWindows";
import { ChatWindowShell } from "./ChatWindowShell";

const rootRoute = createRootRoute({
  // Every link leads out of a window that has no way to sign in; the shell offers the way back.
  beforeLoad: async () => ({
    signedIn:
      isLocalEnvironmentDisabled() ||
      isHostedStaticApp(new URL(window.location.href)) ||
      (await resolveInitialServerAuthGateState()).status === "authenticated",
  }),
  component: ChatWindowShell,
  errorComponent: RootRouteErrorView,
});

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: "/" }),
  createRoute({ getParentRoute: () => rootRoute, path: "/$environmentId/$threadId" }),
]);

/** First parts of two-part addresses that are not chats. */
const NOT_CHATS = new Set(["draft", "settings", "projects", "terminal", "workflows"]);

/** What an address of the app means in a chat's own window. */
export type ChatWindowDestination =
  | { readonly kind: "chat"; readonly threadRef: ScopedThreadRef }
  /** The app's start page: this window's chat is gone and nothing is left to show. */
  | { readonly kind: "nothing" }
  /** Any other page belongs to the main window. */
  | { readonly kind: "main"; readonly path: string };

export function chatWindowDestination(path: string): ChatWindowDestination {
  const parts = (path.split(/[?#]/)[0] ?? "").split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return { kind: "nothing" };
  if (parts.length === 2 && !NOT_CHATS.has(parts[0]!))
    return {
      kind: "chat",
      threadRef: {
        environmentId: decodeURIComponent(parts[0]!) as EnvironmentId,
        threadId: decodeURIComponent(parts[1]!) as ThreadId,
      },
    };
  return { kind: "main", path };
}

/**
 * The router of a window that shows one chat. The same code runs here as in the main window and
 * goes to the same places, so `navigate` itself decides: another chat opens here, or in the
 * window it already has, and every other page opens in the main window.
 */
export function getChatWindowRouter(history: RouterHistory): AppRouter {
  const router = createRouter({ routeTree, history, context: {} });
  const navigateHere = router.navigate;
  const navigate: typeof router.navigate = async (options) => {
    const path = options.href ?? router.buildLocation(options as never).href;
    const destination = chatWindowDestination(path);
    if (destination.kind === "nothing") return closeChatWindow();
    if (destination.kind === "main") return openInMainWindow(destination.path);
    const { environmentId, threadId } = destination.threadRef;
    const current = chatWindowDestination(router.state.location.href);
    const staysHere =
      current.kind === "chat" &&
      current.threadRef.environmentId === environmentId &&
      current.threadRef.threadId === threadId;
    if (!staysHere) {
      const inOwnWindow = await window.desktopBridge?.chatWindows
        ?.open(destination.threadRef, { existingOnly: true })
        .catch(() => false);
      if (inOwnWindow) return;
    }
    return navigateHere(options);
  };
  router.navigate = navigate;
  router.subscribe("onBeforeNavigate", dismissActiveTooltip);
  router.subscribe("onBeforeNavigate", closeOpenMenus);
  router.subscribe("onResolved", dismissActiveTooltip);
  // The app's hooks are typed for the main window's routes; here they meet the few of this one.
  return router as unknown as AppRouter;
}
