import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as IpcChannels from "../channels.ts";
import { ANY_APP_WINDOW, makeIpcMethod } from "../DesktopIpc.ts";

/** Chromium holds what a page stores in memory for up to a minute. This puts it on disk now. */
export const writeLocalStorage = makeIpcMethod({
  channel: IpcChannels.WRITE_LOCAL_STORAGE_CHANNEL,
  callers: ANY_APP_WINDOW,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localStorage.write")(function* (_input, event) {
    yield* Effect.sync(() => {
      if (event) Electron.webContents.fromId(event.sender.id)?.session.flushStorageData();
    });
  }),
});
