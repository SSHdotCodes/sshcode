import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import { LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANGED_CHANNEL } from "../channels.ts";

export interface BroadcastTargetWindow {
  readonly isDestroyed: () => boolean;
  readonly webContents: {
    readonly isDestroyed: () => boolean;
    readonly send: (channel: string) => void;
  };
}

function broadcastToWindows(
  getWindows: () => ReadonlyArray<BroadcastTargetWindow> = () =>
    Electron.BrowserWindow.getAllWindows(),
): void {
  for (const window of getWindows()) {
    try {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANGED_CHANNEL);
      }
    } catch {
      // A window closing mid-iteration must not abort pushes for other windows.
    }
  }
}

export interface InstallLocalEnvironmentBootstrapsBroadcastOptions {
  readonly broadcast?: () => void;
  readonly getWindows?: () => ReadonlyArray<BroadcastTargetWindow>;
}

/**
 * Pushes a wake signal to open renderer windows whenever a local backend starts,
 * restarts, stops, or changes config so renderers do not have to poll
 * `getLocalEnvironmentBootstraps` over blocking sync IPC every few seconds.
 */
export const installLocalEnvironmentBootstrapsBroadcast = Effect.fn(
  "desktop.ipc.installLocalEnvironmentBootstrapsBroadcast",
)(function* (options?: InstallLocalEnvironmentBootstrapsBroadcastOptions) {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const broadcast = options?.broadcast ?? (() => broadcastToWindows(options?.getWindows));

  yield* pool.topologyChanges.pipe(
    Stream.runForEach(() => Effect.sync(broadcast).pipe(Effect.catchCause(() => Effect.void))),
    Effect.catchCause(() => Effect.void),
    Effect.forkScoped,
  );
});
