import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { trustedSenderWindow } from "../../electron/chatWindows.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as Channels from "../channels.ts";
import { isTrustedMainFrameSender, type TrustedMainFrameWindow } from "../trustedOrigin.ts";
import { DesktopMediaStore, validateDesktopMediaInput } from "./mediaStore.ts";

class DesktopMediaError extends Schema.TaggedError<DesktopMediaError>()("DesktopMediaError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Media could not be prepared.";
  }
}

/** Only the live main frame of the app's main window at a trusted origin may use native media actions. */
export function isTrustedMediaSender(
  event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
  main: TrustedMainFrameWindow | null,
  allowedOriginUrl?: string,
): boolean {
  return isTrustedMainFrameSender({ event, window: main, allowedOriginUrl });
}

export function mediaIpcMethods(store: DesktopMediaStore, allowedOriginUrl?: string) {
  const trustedWindow = Effect.fn("desktop.ipc.media.trustedWindow")(function* (
    event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
  ) {
    const main = Option.getOrNull(yield* (yield* ElectronWindow.ElectronWindow).main);
    const window = trustedSenderWindow(event, main, allowedOriginUrl);
    if (window === null) return yield* new DesktopMediaError({ cause: "unauthorized sender" });
    return window;
  });
  const prepare = DesktopIpc.makeIpcMethod({
    channel: Channels.PREPARE_DESKTOP_MEDIA_CHANNEL,
    callers: DesktopIpc.ANY_APP_WINDOW,
    payload: Schema.Unknown,
    result: Schema.String,
    handler: (input, event) =>
      Effect.gen(function* () {
        yield* trustedWindow(event);
        if (!validateDesktopMediaInput(input))
          return yield* new DesktopMediaError({ cause: "invalid data" });
        return yield* Effect.tryPromise({
          try: () => store.prepare(input),
          catch: (cause) => new DesktopMediaError({ cause }),
        });
      }),
  });
  const preview = DesktopIpc.makeIpcMethod({
    channel: Channels.PREVIEW_DESKTOP_MEDIA_CHANNEL,
    callers: DesktopIpc.ANY_APP_WINDOW,
    payload: Schema.String,
    result: Schema.Boolean,
    handler: (token, event) =>
      Effect.gen(function* () {
        const window = yield* trustedWindow(event);
        const file = store.get(token);
        if (!file) return false;
        return yield* Effect.try({
          try: () => {
            window.previewFile(file);
            store.pinPreview(token);
            return true;
          },
          catch: (cause) => new DesktopMediaError({ cause }),
        });
      }),
  });
  const close = DesktopIpc.makeIpcMethod({
    channel: Channels.CLOSE_DESKTOP_MEDIA_PREVIEW_CHANNEL,
    callers: DesktopIpc.ANY_APP_WINDOW,
    payload: Schema.String,
    result: Schema.Void,
    handler: (token, event) =>
      Effect.gen(function* () {
        const window = yield* trustedWindow(event);
        yield* Effect.try({
          try: () => {
            if (store.closePreview(token)) window.closeFilePreview();
          },
          catch: (cause) => new DesktopMediaError({ cause }),
        });
      }),
  });
  return { prepare, preview, close };
}

/** Starts drag only for an owned token sent by the main frame of the app window it came from. */
export function startDesktopMediaDrag(
  event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
  window: Electron.BrowserWindow | null,
  token: unknown,
  store: DesktopMediaStore,
  icon: () => Electron.NativeImage,
  allowedOriginUrl?: string,
): boolean {
  if (!isTrustedMediaSender(event, window, allowedOriginUrl)) return false;
  const file = store.get(token, "drag", event?.sender.id);
  if (!file || !window) return false;
  try {
    const appIcon = icon();
    const dragIcon = appIcon.isEmpty() ? Electron.nativeImage.createFromNamedImage("doc") : appIcon;
    if (dragIcon.isEmpty()) return false;
    window.webContents.startDrag({ file, icon: dragIcon.resize({ width: 64, height: 64 }) });
    return true;
  } catch {
    return false;
  }
}

export const installMediaIpc = Effect.fn("desktop.ipc.installMedia")(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const windows = yield* ElectronWindow.ElectronWindow;
  const assets = yield* DesktopAssets.DesktopAssets;
  const icons = yield* assets.iconPaths;
  const allowedOriginUrl = getDesktopUrl(environment.isDevelopment);
  const maybeStore = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => DesktopMediaStore.create(),
      catch: (cause) => new DesktopMediaError({ cause }),
    }).pipe(Effect.option),
    (store) =>
      Option.isSome(store)
        ? Effect.promise(() => store.value.dispose()).pipe(Effect.orDie)
        : Effect.void,
  );
  if (Option.isNone(maybeStore)) return;
  const store = maybeStore.value;
  const methods = mediaIpcMethods(store, allowedOriginUrl);
  yield* ipc.handle(methods.prepare);
  yield* ipc.handle(methods.preview);
  yield* ipc.handle(methods.close);
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.PREPARE_ORIGINAL_DRAG_CHANNEL,
      callers: DesktopIpc.ANY_APP_WINDOW,
      payload: Schema.String.check(Schema.isMaxLength(16384)),
      result: Schema.NullOr(Schema.Struct({ token: Schema.String, path: Schema.String })),
      handler: (ticket, event) =>
        Effect.gen(function* () {
          if (!event || !(yield* settings.get).localEnvironmentEnabled) return null;
          const primary = yield* pool.primary;
          const config = yield* primary.currentConfig;
          if (Option.isNone(config) || !(yield* primary.snapshot).ready) return null;
          const bearer = yield* auth.getBearerToken;
          // HEAD consumes the ticket and checks the session and the file's identity
          // exactly as a download would, without pulling the file through the window.
          return yield* Effect.tryPromise({
            try: (signal) =>
              store.prepareOriginal(ticket, event.sender.id, async (route) => {
                const response = await Electron.net.fetch(
                  new URL(route, config.value.httpBaseUrl).href,
                  {
                    method: "HEAD",
                    headers: { Authorization: `Bearer ${bearer}` },
                    redirect: "error",
                    credentials: "omit",
                    cache: "no-store",
                    signal,
                  },
                );
                return (
                  response.status === 200 &&
                  response.headers.get("content-disposition")?.startsWith("attachment;") === true
                );
              }),
            catch: (cause) => new DesktopMediaError({ cause }),
          });
        }).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => null),
        ),
    }),
  );
  const onDrag = (event: Electron.IpcMainEvent, token: unknown) => {
    if (!ipc.isTrustedEvent(event, DesktopIpc.ANY_APP_WINDOW)) return;
    const main = Option.getOrNull(Effect.runSync(windows.main));
    startDesktopMediaDrag(
      event,
      trustedSenderWindow(event, main, allowedOriginUrl),
      token,
      store,
      () =>
        Option.isSome(icons.png)
          ? Electron.nativeImage.createFromPath(icons.png.value)
          : Electron.nativeImage.createEmpty(),
      allowedOriginUrl,
    );
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => Electron.ipcMain.on(Channels.DRAG_DESKTOP_MEDIA_CHANNEL, onDrag)),
    () =>
      Effect.sync(() => {
        Electron.ipcMain.removeListener(Channels.DRAG_DESKTOP_MEDIA_CHANNEL, onDrag);
      }),
  );
});
