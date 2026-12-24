import { createBrowserHistory, createHashHistory, RouterProvider } from "@tanstack/react-router";

import "../index.css";

import { installAppAttentionMotionPause } from "../appAttention";
import { QuitHoldOverlay } from "../components/QuitHoldOverlay";
import { isElectron } from "../env";
import { renderRoot } from "../lib/renderRoot";
import {
  syncDocumentElectronPlatformClasses,
  syncDocumentWindowControlsOverlayClass,
} from "../lib/windowControlsOverlay";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { getChatWindowRouter } from "./chatWindowRouter";
import { shareDraftsBetweenWindows } from "./sharedDrafts";
import { connectWindows } from "./windowMessages";

const router = getChatWindowRouter(isElectron ? createHashHistory() : createBrowserHistory());

if (isElectron) {
  syncDocumentElectronPlatformClasses(navigator.platform);
  syncDocumentWindowControlsOverlayClass();
}
installAppAttentionMotionPause();
connectWindows();
shareDraftsBetweenWindows();

/** The entry of a window that shows one chat. It loads nothing the rest of the app needs. */
export const startup = renderRoot(
  <AppAtomRegistryProvider>
    <RouterProvider router={router} />
    <QuitHoldOverlay />
  </AppAtomRegistryProvider>,
  router.load(),
);
