import type { DesktopBridge } from "@t3tools/contracts";

type OptionalMember = {
  [Key in keyof DesktopBridge]-?: undefined extends DesktopBridge[Key] ? Key : never;
}[keyof DesktopBridge];

/**
 * What a chat window's page does not get, so features that belong to the main window find nothing
 * to use there and stay off. The main process refuses the same calls by window, whatever a page
 * tries; this only saves the page from asking.
 */
const MAIN_WINDOW_ONLY = [
  "appActivation",
  "acknowledgeSnapShot",
  "applySnapShotConfig",
  "cancelProviderAuthCallback",
  "cancelUpdateWhenIdle",
  "checkSnapShotShortcut",
  "clearConnectionCatalog",
  "cliCommand",
  "closeNotification",
  "dismissSnapShotAnimation",
  "focusNotificationWindow",
  "getSnapShotState",
  "installUpdateWhenIdle",
  "listPendingSnapShots",
  "onMenuBarOpenChat",
  "onNotificationBadgeClear",
  "onNotificationResponse",
  "onSnapShotEvent",
  "pickProjectFavicon",
  "pickThemeFiles",
  "preview",
  "previewSnapShotConfig",
  "readSnapShot",
  "receiveProviderAuthCallback",
  "requestSnapShotPermissions",
  "setKeepAwake",
  "setLocalEnvironmentEnabled",
  "setMenuBarStatus",
  "setNotificationBadge",
  "setSnapShotAnimationDestination",
  "setSnapShotShortcutSuppressed",
  "setupSnapShot",
  "showNotification",
  "webLinks",
] as const satisfies ReadonlyArray<OptionalMember>;

export function chatWindowBridge(
  bridge: DesktopBridge,
  chatWindow: NonNullable<DesktopBridge["chatWindow"]>,
): DesktopBridge {
  const own: DesktopBridge = { ...bridge, chatWindow };
  for (const member of MAIN_WINDOW_ONLY) delete own[member];
  return own;
}
