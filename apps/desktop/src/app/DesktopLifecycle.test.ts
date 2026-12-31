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
import { confirmWorkflowLoss, flushRendererStorage } from "./rendererStorage.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: Effect.Effect<void> = Effect.void,
  whenReady = Effect.void,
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
    whenReady,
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

  // Keep the question open while other app events arrive.
  const askingApp = (
    ask?: () => Effect.Effect<number, ElectronDialog.ElectronDialogShowMessageBoxError>,
    stopped = Effect.void,
    flushMainWindowBounds = Effect.void,
    whenReady = Effect.void,
  ) =>
    Effect.gen(function* () {
      const buttons: string[] = [];
      const sheets: AbortSignal[] = [];
      const reveals: number[] = [];
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const events: string[] = [];
      const asked = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<number>();
      const ended = yield* Deferred.make<void>();
      const window = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          executeJavaScript: (script: string) => {
            const page = new EventTarget();
            page.addEventListener("t3code:flush-pending-storage", (event) => {
              const detail = (event as CustomEvent).detail;
              detail.hasUnsavedWorkflows = () => true;
              detail.waitUntil(Promise.resolve(false));
            });
            return new Function("window", `return ${script}`)(page);
          },
          session: { flushStorageData: () => {} },
        },
      } as unknown as Electron.BrowserWindow;
      const note = (event: string) =>
        Effect.sync(() => {
          events.push(event);
        });
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            appListeners,
            note("quit").pipe(Effect.andThen(Deferred.succeed(ended, undefined)), Effect.asVoid),
            (code) =>
              note(`exit ${code}`).pipe(
                Effect.andThen(Deferred.succeed(ended, undefined)),
                Effect.asVoid,
              ),
            note("start again"),
            whenReady,
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          Layer.mock(ElectronDialog.ElectronDialog)({
            showMessageBox: (options) =>
              note("question").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    buttons.push(...(options.buttons ?? []));
                    if (options.signal) sheets.push(options.signal);
                  }),
                ),
                Effect.andThen(Deferred.succeed(asked, undefined)),
                Effect.andThen(ask ? ask() : Deferred.await(answer)),
                Effect.map((response) => ({ response, checkboxChecked: false })),
              ),
          }),
        ),
        Layer.provideMerge(layerElectronWindow(note("windows closed"), window)),
        Layer.provideMerge(
          layerDesktopWindow({
            flushMainWindowBounds,
            activate: Effect.sync(() => {
              reveals.push(sheets.length);
            }),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "darwin",
            isDevelopment: false,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(
          Layer.mock(DesktopShutdown.DesktopShutdown)({
            request: note("servers stopped"),
            awaitComplete: stopped,
          }),
        ),
        Layer.provideMerge(DesktopState.layer),
      );
      const send = (name: string) => appListeners.get(name)?.({ preventDefault: () => {} });
      return { layer, send, events, buttons, asked, answer, ended, window, sheets, reveals };
    });

  it.effect.each([
    ["lets the user stay when a workflow could not be saved, then quit again", true],
    ["quits by itself when nobody answers the question about an unsaved workflow", false],
  ] as const)("%s", ([, answers]) =>
    Effect.gen(function* () {
      let questions = 0;
      const { layer, send, events, asked, ended } = yield* askingApp(() =>
        answers ? Effect.succeed(questions++) : Effect.never,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          const quit = () => send("before-quit");
          quit();
          yield* Deferred.await(asked);
          yield* Effect.yieldNow;
          assert.notInclude(events, "windows closed");
          if (answers) {
            assert.isFalse(yield* Ref.get((yield* DesktopState.DesktopState).quitting));
            quit();
          } else yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(ended);
          assert.equal(questions, answers ? 2 : 0);
          assert.include(events, "windows closed");
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["before-quit", "SIGTERM"])(
    "a quit that hangs before its question ends with a repeated %s",
    (again) =>
      Effect.gen(function* () {
        const { layer, send, events, ended } = yield* askingApp(undefined, undefined, Effect.never);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = new Set(process.listeners("SIGTERM"));
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            yield* lifecycle.whenReady;
            const term = process.listeners("SIGTERM").find((entry) => !before.has(entry));
            const quit = () => (again === "SIGTERM" ? term?.("SIGTERM") : send(again));
            send("before-quit");
            yield* Effect.yieldNow;
            quit();
            yield* TestClock.adjust("9 seconds");
            assert.notInclude(events, "exit 0");
            yield* TestClock.adjust("2 seconds");
            quit();
            yield* Deferred.await(ended);
            assert.deepEqual(events, ["exit 0"]);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect("names what a restart loses", () =>
    Effect.gen(function* () {
      const { layer, buttons, ended } = yield* askingApp(() => Effect.succeed(1));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("test");
          yield* Deferred.await(ended);
          assert.deepEqual(buttons, ["Keep working", "Restart anyway"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a dialog that cannot open does not block quitting", () =>
    Effect.gen(function* () {
      const { layer, send, events, ended } = yield* askingApp(() =>
        Effect.fail(
          new ElectronDialog.ElectronDialogShowMessageBoxError({
            type: "warning",
            titleLength: null,
            messageLength: 1,
            detailLength: null,
            buttonCount: 2,
            cause: new Error("window gone"),
          }),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          send("before-quit");
          yield* Deferred.await(ended);
          assert.deepEqual(events, ["question", "windows closed", "servers stopped", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["before-quit", "SIGTERM", "update"] as const)(
    "%s dismisses Reload before asking its own question",
    (way) =>
      Effect.gen(function* () {
        const { layer, window, send, buttons, asked, answer, sheets } = yield* askingApp();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = new Set(process.listeners("SIGTERM"));
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            yield* lifecycle.whenReady;
            const dialog = yield* ElectronDialog.ElectronDialog;
            const state = yield* DesktopState.DesktopState;
            const reload = yield* confirmWorkflowLoss(window, dialog, state, "reload").pipe(
              Effect.forkChild,
            );
            yield* Deferred.await(asked);
            if (way === "SIGTERM") {
              process.listeners("SIGTERM").find((entry) => !before.has(entry))?.("SIGTERM");
            } else if (way === "update") {
              yield* confirmWorkflowLoss(window, dialog, state, "restart").pipe(Effect.forkChild);
            } else send(way);
            yield* TestClock.adjust("1 second");
            assert.deepEqual(buttons, [
              "Keep working",
              "Reload anyway",
              "Keep working",
              way === "update" ? "Restart anyway" : "Quit anyway",
            ]);
            assert.isFalse(yield* Fiber.join(reload));
            assert.deepEqual(
              sheets.map((sheet) => sheet.aborted),
              [true, false],
            );
            if (way !== "update") send("before-quit");
            yield* Deferred.succeed(answer, 1);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(buttons, 4);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    ["reload", false],
    ["restart", true],
  ] as const)("without an answer, a %s goes ahead: %s", ([leaving, goesAhead]) =>
    Effect.gen(function* () {
      const { layer, window, asked, sheets } = yield* askingApp();
      yield* Effect.gen(function* () {
        const dialog = yield* ElectronDialog.ElectronDialog;
        const state = yield* DesktopState.DesktopState;
        const question = yield* confirmWorkflowLoss(window, dialog, state, leaving).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(asked);
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(yield* Fiber.join(question), goesAhead);
        assert.isTrue(sheets[0]?.aborted);
        assert.isNull(yield* Ref.get(state.workflowQuestion));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "installs the two signal handlers only while Electron is ready and the scope is open",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const { layer } = yield* askingApp(undefined, undefined, undefined, Deferred.await(ready));
        const counts = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
        const before = counts();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            const waiting = yield* lifecycle.whenReady.pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            assert.deepEqual(counts(), before);
            yield* Deferred.succeed(ready, undefined);
            yield* Fiber.join(waiting);
            assert.deepEqual(
              counts(),
              before.map((count) => count + 1),
            );
          }),
        ).pipe(Effect.provide(layer));
        assert.deepEqual(counts(), before);
      }),
  );

  it.effect.each([
    ["SIGINT", "over the question"],
    ["SIGTERM", "over the question"],
    ["SIGTERM", "immediately"],
  ] as const)(
    "a first %s reveals the main window and asks once even if repeated %s",
    ([name, again]) =>
      Effect.gen(function* () {
        const { layer, events, asked, ended, reveals } = yield* askingApp();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = new Set(process.listeners(name));
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;
            yield* lifecycle.whenReady;
            const signal = process.listeners(name).find((entry) => !before.has(entry))!;
            const state = yield* DesktopState.DesktopState;
            state.pendingQuitWindows.add({
              show: () => {
                if (!events.includes("visible")) events.push("visible");
              },
              restoreFullScreen: () => {},
            });
            signal(name);
            if (again !== "immediately") {
              yield* Effect.raceFirst(Deferred.await(asked), Deferred.await(ended));
              assert.deepEqual(events, ["visible", "question"]);
            }
            signal(name);
            yield* TestClock.adjust("1 second");
            assert.isTrue(yield* Deferred.isDone(ended));
            assert.deepEqual(reveals, [0]);
            assert.deepEqual(events, [
              "visible",
              "question",
              "windows closed",
              "servers stopped",
              "quit",
            ]);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect("Keep working after a signal leaves the application and its signal handler alive", () =>
    Effect.gen(function* () {
      let questions = 0;
      const { layer, window, asked, ended, events } = yield* askingApp(() =>
        ++questions === 1 ? Effect.never : Effect.succeed(questions === 2 ? 0 : 1),
      );
      const before = new Set(process.listeners("SIGTERM"));
      const finish = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const program = Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          yield* lifecycle.whenReady;
          const dialog = yield* ElectronDialog.ElectronDialog;
          const state = yield* DesktopState.DesktopState;
          yield* confirmWorkflowLoss(window, dialog, state, "reload").pipe(Effect.forkChild);
          yield* Deferred.await(finish);
        }),
      ).pipe(Effect.provide(layer));
      DesktopLifecycle.runMain(program, {
        teardown: () => {
          Deferred.doneUnsafe(closed, Effect.void);
        },
      });
      const signal = () => {
        for (const listener of process.listeners("SIGTERM")) {
          if (!before.has(listener)) listener("SIGTERM");
        }
      };
      try {
        yield* Deferred.await(asked);
        signal();
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(closed));
        assert.deepEqual(events, ["question", "question"]);
        signal();
        yield* Deferred.await(ended);
        assert.deepEqual(events, [
          "question",
          "question",
          "question",
          "windows closed",
          "servers stopped",
          "quit",
        ]);
      } finally {
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(closed);
      }
    }),
  );

  it.effect("Cmd+Q again after 12 seconds of the question does not cut the servers off", () =>
    Effect.gen(function* () {
      const { layer, send, events, asked, answer, ended } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          send("before-quit");
          yield* Deferred.await(asked);
          yield* TestClock.adjust("12 seconds");
          send("before-quit");
          yield* TestClock.adjust("17 seconds");
          send("before-quit");
          assert.deepEqual(events, ["question"]);
          yield* Deferred.succeed(answer, 1);
          yield* Deferred.await(ended);
          assert.deepEqual(events, ["question", "windows closed", "servers stopped", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("coming back to the question by the Dock icon does not start the app again", () =>
    Effect.gen(function* () {
      const { layer, send, events, asked, answer, ended, reveals } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          send("before-quit");
          yield* Deferred.await(asked);
          assert.deepEqual(reveals, [0]);
          send("activate");
          yield* Effect.yieldNow;
          assert.deepEqual(reveals, [0, 1]);
          yield* Deferred.succeed(answer, 1);
          yield* Deferred.await(ended);
          assert.deepEqual(events, ["question", "windows closed", "servers stopped", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a signal answers the question even if Keep working arrives later", () =>
    Effect.gen(function* () {
      const { layer, send, events, asked, answer, ended } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = new Set(process.listeners("SIGTERM"));
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          yield* lifecycle.whenReady;
          const term = process.listeners("SIGTERM").find((entry) => !before.has(entry));
          send("before-quit");
          yield* Deferred.await(asked);
          term?.("SIGTERM");
          yield* Deferred.await(ended);
          yield* Deferred.succeed(answer, 0);
          assert.deepEqual(events, ["question", "windows closed", "servers stopped", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("starts the ten seconds for a stalled shutdown after the answer", () =>
    Effect.gen(function* () {
      const { layer, send, events, asked, answer } = yield* askingApp(undefined, Effect.never);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          send("before-quit");
          yield* Deferred.await(asked);
          yield* TestClock.adjust("25 seconds");
          yield* Deferred.succeed(answer, 1);
          yield* TestClock.adjust("9 seconds");
          send("before-quit");
          assert.deepEqual(events, ["question", "windows closed", "servers stopped"]);
          yield* TestClock.adjust("1 second");
          send("before-quit");
          assert.include(events, "exit 0");
        }),
      ).pipe(Effect.provide(layer));
    }),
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
            // The last look.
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
            // The last look.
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
            yield* lifecycle.whenReady;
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
          "renderer flush",
          "storage flush",
          "destroy",
          "stop servers",
          "exit",
        ]);
      }),
  );

  it.effect("checks the drawing on the main clock if a hidden page is still saving", () =>
    Effect.gen(function* () {
      let dirty = true;
      const page = new EventTarget();
      page.addEventListener("t3code:flush-pending-storage", (event) => {
        const detail = (event as CustomEvent).detail;
        detail.hasUnsavedWorkflows = () => dirty;
        detail.waitUntil(new Promise(() => {}));
      });
      page.addEventListener("t3code:check-unsaved-workflows", (event) => {
        if (dirty) event.preventDefault();
      });
      const window = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          executeJavaScript: (script: string) =>
            new Function("window", "setTimeout", `return ${script}`)(page, () => {}),
          session: { flushStorageData: () => {} },
        },
      } as unknown as Electron.BrowserWindow;
      for (const pending of [true, false]) {
        dirty = true;
        const fiber = yield* flushRendererStorage(window).pipe(Effect.forkChild);
        yield* TestClock.adjust("500 millis");
        dirty = pending;
        yield* TestClock.adjust("250 millis");
        assert.equal(yield* Fiber.join(fiber), pending);
      }
    }),
  );

  it.effect(
    "an unattended restart still goes ahead after showing the question for 30 seconds",
    () =>
      Effect.gen(function* () {
        const { layer, events, asked, ended, reveals } = yield* askingApp();
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("settings");
            yield* Deferred.await(asked);
            assert.deepEqual(reveals, [0]);
            yield* TestClock.adjust("29 seconds");
            assert.deepEqual(events, ["question"]);
            yield* TestClock.adjust("1 second");
            yield* Deferred.await(ended);
            assert.deepEqual(events, [
              "question",
              "windows closed",
              "servers stopped",
              "start again",
              "exit 0",
            ]);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a restart from Settings also waits for the unsaved drawing", () =>
    Effect.gen(function* () {
      const { layer, events, asked, answer, ended } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          let restored = false;
          const restart = yield* lifecycle
            .relaunch(
              "settings",
              Effect.sync(() => {
                restored = true;
              }),
            )
            .pipe(Effect.forkChild);
          assert.isFalse(restored);
          yield* Effect.raceFirst(Deferred.await(asked), Deferred.await(ended));
          assert.deepEqual(events, ["question"]);
          yield* Deferred.succeed(answer, 0);
          yield* TestClock.adjust("31 seconds");
          yield* Fiber.join(restart);
          assert.isTrue(restored);
          assert.deepEqual(events, ["question"]);
          assert.isFalse(yield* Ref.get((yield* DesktopState.DesktopState).quitting));
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    ["Quit anyway", 1],
    ["Keep working", 0],
  ] as const)("a quit just after a setting was saved: %s decides about the setting", ([, choice]) =>
    Effect.gen(function* () {
      const { layer, send, events, asked, answer, ended } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          let setting = "off";
          const restart = yield* lifecycle
            .relaunch(
              "network access",
              Effect.sync(() => {
                setting = "on";
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }));
          // Before the restart has asked anything.
          send("before-quit");
          yield* Deferred.await(asked);
          yield* TestClock.adjust("5 seconds");
          assert.equal(setting, "off");
          yield* Deferred.succeed(answer, choice);
          if (choice === 1) yield* Deferred.await(ended);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(restart);
          assert.equal(setting, choice === 1 ? "off" : "on");
          assert.equal(events.includes("quit"), choice === 1);
          assert.notInclude(events, "start again");
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a quit while an update stops the servers leaves the windows to the update", () =>
    Effect.gen(function* () {
      const { layer, send, events, ended } = yield* askingApp();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
          const state = yield* DesktopState.DesktopState;
          yield* Ref.set(state.quitting, true);
          yield* Ref.set(state.preparingUpdate, true);
          send("before-quit");
          yield* TestClock.adjust("1 second");
          assert.deepEqual(events, []);
          // The update has checked the windows and quits.
          yield* Ref.set(state.preparingUpdate, false);
          send("before-quit");
          yield* Deferred.await(ended);
          assert.deepEqual(events, ["windows closed", "servers stopped", "quit"]);
        }),
      ).pipe(Effect.provide(layer));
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
      const fiber = yield* flushRendererStorage(window).pipe(Effect.forkChild);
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
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* lifecycle
          .relaunch(
            "test",
            Effect.sync(() => {
              events.push("restored");
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(destroyed);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(done);
      }).pipe(Effect.provide(layer));

      assert.deepEqual(events, expected);
    }),
  );
});
