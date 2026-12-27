import { createHashHistory, createBrowserHistory } from "@tanstack/react-router";

import "./index.css";

import { prepareProviderAuthDelivery } from "./providerAuthDelivery";
import { isElectron } from "./env";
import { getRouter } from "./router";
import {
  syncDocumentElectronPlatformClasses,
  syncDocumentWindowControlsOverlayClass,
} from "./lib/windowControlsOverlay";
import { AppRoot } from "./AppRoot";
import { installAppAttentionMotionPause } from "./appAttention";
import { connectWindows } from "./chatWindow/windowMessages";
import { installChatSwitchTiming } from "./lib/chatSwitchTiming";
import { installPendingControlFocus } from "./lib/pendingControlFocus";
import { renderRoot } from "./lib/renderRoot";
import { installUnseenPage } from "./lib/unseenPage";

prepareProviderAuthDelivery();
installUnseenPage();

// Electron loads the app from a file-backed shell, so hash history avoids path resolution issues.
const history = isElectron ? createHashHistory() : createBrowserHistory();

const router = getRouter(history);
installChatSwitchTiming(router);

if (isElectron) {
  syncDocumentElectronPlatformClasses(navigator.platform);
  syncDocumentWindowControlsOverlayClass();
}

installAppAttentionMotionPause();
installPendingControlFocus();
connectWindows();

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = renderRoot(<AppRoot router={router} />, initialRouteLoad);
