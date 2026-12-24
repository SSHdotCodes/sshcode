import type { DesktopBridge } from "@t3tools/contracts";
import { assert, it } from "vite-plus/test";

import { chatWindowBridge } from "./chatWindowBridge.ts";

it("gives a chat window's page what a chat needs and none of the main window's parts", () => {
  const nothing = () => undefined as never;
  const main = {
    getClientSettings: nothing,
    getConnectionCatalog: nothing,
    preview: {},
    setKeepAwake: nothing,
    setMenuBarStatus: nothing,
    setNotificationBadge: nothing,
    showNotification: nothing,
  } as never as DesktopBridge;
  const own = { openInMainWindow: nothing, getKeepOnTop: nothing, setKeepOnTop: nothing };

  assert.deepStrictEqual(Object.keys(chatWindowBridge(main, own)).toSorted(), [
    "chatWindow",
    "getClientSettings",
    "getConnectionCatalog",
  ]);
  assert.isDefined(main.preview);
});
