import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { findFolderTrouble } from "./folderTrouble.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";

/** The app is up, or someone quit it before it was: what fails from then on is no failed start. */
export const StartupOver = Context.Reference<Ref.Ref<boolean>>("@t3tools/desktop/app/StartupOver", {
  defaultValue: () => Ref.makeUnsafe(false),
});

const describe = Effect.fnUntraced(function* (
  cause: Cause.Cause<unknown>,
): Effect.fn.Return<
  { readonly message: string; readonly detail: string },
  never,
  DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
> {
  const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const trouble = yield* findFolderTrouble(stateDir);
  if (trouble === "disk-full") {
    return {
      message: "SSHCode can't start because the disk is full",
      detail: "Free up some space, then try again.",
    };
  }
  if (trouble === "not-writable") {
    return {
      message: "SSHCode can't start because it can't write to its folder",
      detail: `Allow writing to ${stateDir}, then try again.`,
    };
  }
  const error = Cause.squash(cause);
  return {
    message: "SSHCode couldn't start",
    detail: error instanceof Error ? error.message : String(error),
  };
});

/**
 * Says why the app can't start when it fails before there is a window that could, and offers to
 * try again. Without this the app just vanished.
 */
export const reportStartupFailure = Effect.fn("desktop.reportStartupFailure")(function* (
  cause: Cause.Cause<unknown>,
) {
  // A second copy ends itself by interrupting its start.
  if (Cause.hasInterruptsOnly(cause) || (yield* Ref.get(yield* StartupOver))) return;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const { message, detail } = yield* describe(cause);
  yield* electronApp.whenReady;
  const { response } = yield* electronDialog.showMessageBox({
    type: "error",
    buttons: ["Try Again", "Quit"],
    defaultId: 0,
    cancelId: 1,
    message,
    detail,
  });
  if (response !== 0) return;
  yield* electronApp.relaunch({ execPath: process.execPath, args: process.argv.slice(1) });
  yield* electronApp.exit(0);
});
