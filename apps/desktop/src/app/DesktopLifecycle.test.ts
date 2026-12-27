import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: Effect.Effect<void> = Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("SSHCode"),
    systemLocale: Effect.succeed("en-US"),
    whenReady: Effect.void,
    requestSingleInstanceLock: Effect.succeed(true),
    quit,
    exit,
    relaunch: () => relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronDialog = Layer.mock(ElectronDialog.ElectronDialog)({});

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(
  destroyAll: Effect.Effect<void> = Effect.void,
  main: Electron.BrowserWindow | null = null,
) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.succeed(Option.fromNullishOr(main)),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly revealLastUsed?: Effect.Effect<boolean>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    chatWindows: {
      revealLastUsed: input.revealLastUsed ?? Effect.succeed(false),
    } as DesktopWindow.DesktopWindow["Service"]["chatWindows"],
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    runMainContentsCommand: () => Effect.void,
    runHistoryCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin", "win32", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(
          layerElectronWindow(destroyAll, {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              executeJavaScript: (script: string) => {
                const page = new EventTarget();
                page.addEventListener("t3code:flush-pending-storage", (event) => {
                  events.push("renderer flush");
                  // Such as an edit in an open file that is on its way to its computer.
                  const save = Promise.resolve().then(() => events.push("file saved"));
                  (event as CustomEvent).detail.waitUntil(save);
                });
                return new Function("window", `return ${script}`)(page);
              },
              session: { flushStorageData: () => events.push("storage flush") },
            },
          } as unknown as Electron.BrowserWindow),
        ),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          const event = { preventDefault: () => undefined } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const eventsBeforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(eventsBeforeCleanup, [
            "flush",
            "renderer flush",
            "file saved",
            "storage flush",
            "destroy",
            "request",
          ]);
          assert.deepEqual(events, [
            "flush",
            "renderer flush",
            "file saved",
            "storage flush",
            "destroy",
            "request",
            "quit",
          ]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["settings restart", "SIGTERM"] as const)(
    "saves what the window still holds before a %s",
    (way) =>
      Effect.gen(function* () {
        const events: string[] = [];
        const done = yield* Deferred.make<void>();
        const finish = Effect.suspend(() => {
          events.push("exit");
          return Deferred.succeed(done, undefined);
        }).pipe(Effect.asVoid);
        const layer = DesktopLifecycle.layer.pipe(
          Layer.provideMerge(layerElectronApp(new Map(), finish, () => finish)),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronDialog),
          Layer.provideMerge(
            layerElectronWindow(
              Effect.sync(() => {
                events.push("destroy");
              }),
              {
                isDestroyed: () => false,
                webContents: {
                  isDestroyed: () => false,
                  executeJavaScript: async () => {
                    events.push("renderer flush");
                  },
                  session: { flushStorageData: () => events.push("storage flush") },
                },
              } as unknown as Electron.BrowserWindow,
            ),
          ),
          Layer.provideMerge(layerDesktopWindow()),
          Layer.provideMerge(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "darwin",
              isDevelopment: false,
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopShutdown.DesktopShutdown, {
              request: Effect.sync(() => {
                events.push("stop servers");
              }),
              awaitRequest: Effect.never,
              markComplete: Effect.void,
              awaitComplete: Effect.void,
              isComplete: Effect.succeed(true),
            }),
          ),
          Layer.provideMerge(DesktopState.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            const before = new Set(process.listeners("SIGTERM"));
            yield* lifecycle.register;
            if (way === "SIGTERM") {
              const listener = process.listeners("SIGTERM").find((entry) => !before.has(entry));
              listener?.("SIGTERM");
            } else {
              yield* lifecycle.relaunch("test");
            }
            yield* Deferred.await(done);
          }),
        ).pipe(Effect.provide(layer));

        assert.deepEqual(events, [
          "renderer flush",
          "storage flush",
          "destroy",
          "stop servers",
          "exit",
        ]);
      }),
  );

  it.effect("does not wait indefinitely for a page, and still puts its drafts on disk", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const window = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          executeJavaScript: (script: string) => {
            const page = new EventTarget();
            page.addEventListener("t3code:flush-pending-storage", (event) => {
              events.push("drafts stored");
              // An edited file on a computer that is away.
              (event as CustomEvent).detail.waitUntil(new Promise(() => {}));
            });
            return new Function("window", `return ${script}`)(page);
          },
          session: { flushStorageData: () => events.push("storage flush") },
        },
      } as unknown as Electron.BrowserWindow;
      const fiber = yield* DesktopLifecycle.flushRendererStorage(window).pipe(Effect.forkChild);
      yield* TestClock.adjust("750 millis");
      yield* Fiber.join(fiber);
      assert.deepEqual(events, ["drafts stored", "storage flush"]);
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    // A click on the Dock icon, or on the alert of a chat that has its own window.
    { name: "returns to the chat window used last", main: true, lastUsed: true, opened: 0 },
    { name: "goes to the main window after that was used", main: true, lastUsed: false, opened: 1 },
    { name: "opens a closed main window", main: false, lastUsed: true, opened: 1 },
  ])("on app activation $name", ({ main, lastUsed, opened }) =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let activationCount = 0;
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(Effect.void, main ? ({} as Electron.BrowserWindow) : null),
        ),
        Layer.provideMerge(
          layerDesktopWindow({
            activate: Effect.sync(() => {
              activationCount += 1;
            }),
            revealLastUsed: Effect.succeed(lastUsed),
          }),
        ),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            isDevelopment: false,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          appListeners.get("activate")?.();
          assert.equal(activationCount, opened);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("ignores app activation while quitting", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let activationCount = 0;
      const activate = Effect.sync(() => {
        activationCount += 1;
      });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow({ activate })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const state = yield* DesktopState.DesktopState;
          yield* lifecycle.register;
          yield* Ref.set(state.quitting, true);

          appListeners.get("activate")?.();

          assert.equal(activationCount, 0);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  // A quit takes some seconds while the servers stop, long enough to change one's mind.
  it.effect.each([
    { quit: "the user", installing: false, expected: ["start again", "quit"] },
    { quit: "an update", installing: true, expected: ["quit"] },
  ])("opens the app again when it was opened during a quit by $quit", ({ installing, expected }) =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const events: string[] = [];
      const done = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const quit = Effect.suspend(() => {
        events.push("quit");
        return Deferred.succeed(done, undefined);
      }).pipe(Effect.asVoid);
      const relaunch = Effect.sync(() => {
        events.push("start again");
      });
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit, undefined, relaunch)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronDialog),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            isDevelopment: false,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(
          Layer.succeed(DesktopShutdown.DesktopShutdown, {
            request: Deferred.succeed(shutdownRequested, undefined).pipe(Effect.asVoid),
            awaitRequest: Effect.never,
            markComplete: Effect.void,
            awaitComplete: Deferred.await(allowShutdown),
            isComplete: Effect.succeed(false),
          }),
        ),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const state = yield* DesktopState.DesktopState;
          yield* lifecycle.register;
          yield* Ref.set(state.quitting, installing);
          appListeners.get("before-quit")?.({ preventDefault: () => undefined });
          yield* Deferred.await(shutdownRequested);
          appListeners.get("activate")?.();
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(done);
        }),
      ).pipe(Effect.provide(layer));

      assert.deepEqual(events, expected);
    }),
  );

  it.effect.each([
    {
      problem: "the servers never stop",
      relaunchFails: false,
      expected: ["start again", "exit 0"],
    },
    {
      problem: "the app can't be started again",
      relaunchFails: true,
      expected: ["start again", "SSHCode couldn't restart: Please open it again.", "exit 1"],
    },
  ])("ends a restart when $problem", ({ relaunchFails, expected }) =>
    Effect.gen(function* () {
      const events: string[] = [];
      const done = yield* Deferred.make<void>();
      const destroyed = yield* Deferred.make<void>();
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            (code) =>
              Effect.suspend(() => {
                events.push(`exit ${code}`);
                return Deferred.succeed(done, undefined);
              }).pipe(Effect.asVoid),
            Effect.sync(() => {
              events.push("start again");
              if (relaunchFails) throw new Error("no such file");
            }),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          Layer.mock(ElectronDialog.ElectronDialog)({
            showErrorBox: (title, content) =>
              Effect.sync(() => {
                events.push(`${title}: ${content}`);
              }),
          }),
        ),
        Layer.provideMerge(
          layerElectronWindow(Deferred.succeed(destroyed, undefined).pipe(Effect.asVoid)),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            isDevelopment: false,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.gen(function* () {
        yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("test");
        yield* Deferred.await(destroyed);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(done);
      }).pipe(Effect.provide(layer));

      assert.deepEqual(events, expected);
    }),
  );
});
