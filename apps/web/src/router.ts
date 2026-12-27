import { createRouter, RouterHistory } from "@tanstack/react-router";

import { dismissActiveTooltip } from "./components/ui/tooltip";
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  const router = createRouter({
    routeTree,
    history,
    context: {},
    // Route components are split chunks (autoCodeSplitting in vite.config);
    // fetching them on hover/focus intent hides the load from the first
    // settings or pull-request navigation.
    defaultPreload: "intent",
  });
  router.subscribe("onBeforeNavigate", dismissActiveTooltip);
  // Hover and focus can resolve an intent preload without leaving the page.
  router.subscribe("onResolved", ({ hrefChanged }) => {
    if (hrefChanged) dismissActiveTooltip();
  });
  return router;
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
