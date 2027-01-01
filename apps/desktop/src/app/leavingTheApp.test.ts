// Ways out of the app that cross: a quit, a restart, an update and a changing page.
// The window, the lifecycle and the updater are the real ones; Electron and the servers are not.
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";
import type * as Electron from "electron";
import { expect, vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopNetworkInterfaces from "../backend/DesktopNetworkInterfaces.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import { setServerExposureMode, setTailscaleServeEnabled } from "../ipc/methods/serverExposure.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopLocalActivity from "../updates/DesktopLocalActivity.ts";
import { makeHarness } from "../updates/updatesTestHarness.ts";
import { addChatWindow, removeChatWindow } from "../electron/chatWindows.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import { setLocalEnvironmentEnabled } from "../ipc/methods/localEnvironment.ts";

vi.mock("electron", () => ({
  app: { focus: vi.fn() },
  screen: { getAllDisplays: () => [] },
  session: {
    fromPartition: () => ({
      getUserAgent: () => "",
      setPermissionRequestHandler() {},
      setUserAgent() {},
    }),
  },
}));

const settle = Effect.repeat(Effect.yieldNow, { times: 8 });
const tick = (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle));
function pageWindow() {
  const page = new EventTarget();
  const model = { dirty: false, destroyed: false, answer: [] as boolean[], flushes: 0 };
  page.addEventListener("t3code:check-unsaved-workflows", (e) => {
    if (model.dirty) e.preventDefault();
  });
  page.addEventListener("t3code:flush-pending-storage", (e) => {
    model.flushes++;
    (e as CustomEvent).detail.hasUnsavedWorkflows = () => model.dirty;
  });
  const isDestroyed = () => model.destroyed;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    isDestroyed,
    getURL: () => "",
    setWindowOpenHandler() {},
    send() {},
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    getZoomFactor: () => 1,
    session: { flushStorageData() {} },
    executeJavaScript: async (script: string): Promise<boolean> => {
      const value = await new Function("window", "return " + script)(page);
      model.answer.push(value);
      return value;
    },
  });
  const target = Object.assign(new NodeEvents.EventEmitter(), {
    webContents,
    isDestroyed,
    setAutoHideCursor() {},
    setWindowButtonPosition() {},
    hide: vi.fn(),
    show: vi.fn(),
    restore: vi.fn(),
    focus: vi.fn(),
    isVisible: (): boolean => true,
    getNormalBounds: () => ({ x: 0, y: 0, width: 1100, height: 780 }),
    loadURL: async () => {},
    isFullScreen: (): boolean => false,
    isMaximized: () => false,
    isMinimized: (): boolean => false,
    getBounds: () => ({ x: 0, y: 0, width: 1100, height: 780 }),
    setOpacity: vi.fn(),
    setFullScreen: vi.fn(),
  });
  return { model, page, webContents, target, window: target as unknown as Electron.BrowserWindow };
}

function rig(localEnvironmentEnabled = true) {
  const main = pageWindow();
  const app = new NodeEvents.EventEmitter();
  const log: string[] = [];
  const world = {
    focused: main.window,
    delayWrite: 0,
    stopDuration: Effect.void as Effect.Effect<void>,
    shuttingDown: Effect.void as Effect.Effect<void>,
    working: localEnvironmentEnabled ? 1 : 0,
    outcome: "mac" as "mac" | "throws" | "silent",
    ended: false,
    dialogFails: false,
    answers: [] as string[],
    atClose: undefined as undefined | (() => void),
  };
  const stop = Deferred.makeUnsafe<void>();
  const stopped = Deferred.makeUnsafe<void>();
  const beforeQuit = () => {
    let prevented = false;
    app.emit("before-quit", {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (!prevented) {
      world.ended = true;
      log.push("quit");
    }
  };
  const harness = makeHarness({
    backendRuns: localEnvironmentEnabled,
    mainWindow: main.window,
    stopBackend: Effect.gen(function* () {
      log.push("stopping");
      yield* Deferred.succeed(stop, undefined);
      yield* Deferred.await(stopped);
      yield* world.stopDuration;
      log.push("stopped");
    }),
    startBackend: Effect.sync(() => {
      log.push("recovered");
    }),
    quitAndInstall: Effect.gen(function* () {
      log.push("install");
      if (world.outcome === "throws")
        return yield* new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: null,
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        });
      if (world.outcome === "mac") beforeQuit();
    }),
  });

  let reply: (response: number) => void = () => {
    throw new Error("no open sheet");
  };
  const layer = DesktopWindow.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopLifecycle.layer,
        DesktopAppSettings.layerTest({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          localEnvironmentEnabled,
        }),
        Layer.mock(DesktopShutdown.DesktopShutdown)({
          request: Effect.suspend(() => world.shuttingDown),
          awaitComplete: Effect.void,
        }),
        Layer.mock(DesktopAssets.DesktopAssets)({
          iconPaths: Effect.succeed({
            ico: Option.none(),
            icns: Option.none(),
            png: Option.none(),
          }),
        }),
        Layer.mock(DesktopClientSettings.DesktopClientSettings)({ get: Effect.succeedNone }),
        Layer.mock(DesktopRendererHistory.DesktopRendererHistory)({ register: () => Effect.void }),
        Layer.mock(ElectronMenu.ElectronMenu)({}),
        Layer.mock(ElectronShell.ElectronShell)({}),
        Layer.mock(ElectronTheme.ElectronTheme)({
          shouldUseDarkColors: Effect.succeed(false),
          onUpdated: () => Effect.void,
        }),
        Layer.mock(DesktopIpc.DesktopIpc)({
          isTrustedEvent: () => false,
          registerWindow: () => Effect.void,
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          isBrowserPartition: () => false,
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: () => Effect.void,
        }),
        Layer.mock(ElectronWindow.ElectronWindow)({
          create: () => Effect.succeed(main.window),
          main: Effect.sync(() =>
            main.model.destroyed ? Option.none() : Option.some(main.window),
          ),
          currentMainOrFirst: Effect.succeedSome(main.window),
          focusedMainOrFirst: Effect.sync(() => Option.some(world.focused)),
          setMain: () => Effect.void,
          clearMain: () => Effect.void,
          reveal: (window) =>
            Effect.scoped(
              ElectronWindow.make.pipe(
                Effect.provideService(HostProcess.Platform, "darwin"),
                Effect.flatMap((api) => api.reveal(window)),
              ),
            ),
          sendAll: () => Effect.void,
          destroyAll: Effect.sync(() => {
            world.atClose?.();
            log.push("destroy");
            main.model.destroyed = true;
          }),
        }),
        Layer.mock(ElectronApp.ElectronApp)({
          on: (name, fn) =>
            Effect.sync(() => {
              app.on(name, fn as never);
            }),
          onBeforeQuitForUpdate: () => Effect.void,
          whenReady: Effect.void,
          quit: Effect.sync(beforeQuit),
          exit: () =>
            Effect.sync(() => {
              log.push("exit");
              world.ended = true;
            }),
          relaunch: () =>
            Effect.sync(() => {
              log.push("relaunch");
            }),
        }),
        Layer.mock(ElectronDialog.ElectronDialog)({
          showMessageBox: (opts) =>
            Effect.gen(function* () {
              const button = opts.buttons![1]!;
              world.answers.push(button);
              log.push(button);
              if (world.dialogFails)
                return yield* new ElectronDialog.ElectronDialogShowMessageBoxError({
                  type: "warning",
                  titleLength: null,
                  messageLength: 1,
                  detailLength: null,
                  buttonCount: 2,
                  cause: new Error("sheet failed"),
                });
              const response = yield* Effect.promise(
                () =>
                  new Promise<number>((resolve) => {
                    reply = resolve;
                  }),
              );
              return { response, checkboxChecked: false };
            }),
        }),
        Layer.succeed(HostProcess.ExecutablePath, "/fixture/app"),
        Layer.succeed(DesktopLocalActivity.DesktopLocalActivity, {
          workingChats: Effect.sync(() => Option.some(world.working)),
        }),
        FileSystem.layerNoop({
          readFileString: () => Effect.succeed(""),
          makeDirectory: () => Effect.void,
          writeFileString: (name) =>
            Effect.gen(function* () {
              if (!name.endsWith(DesktopUpdates.DESKTOP_UPDATE_INSTALL_RECORD_FILE)) return;
              log.push("writing record");
              if (world.delayWrite) yield* Effect.sleep(world.delayWrite);
            }),
          remove: () => Effect.void,
        }),
        DesktopConfig.layerTest({ T3CODE_DESKTOP_MOCK_UPDATES: "true" }),
      ),
    ),
    Layer.provideMerge(harness.layer),
  );
  const setup = Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const desktop = yield* DesktopWindow.DesktopWindow;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    yield* Deferred.succeed(state.windowsCanOpen, undefined);
    yield* lifecycle.register;
    const prior = new Set(process.listeners("SIGTERM"));
    yield* lifecycle.whenReady;
    const term = process.listeners("SIGTERM").find((f) => !prior.has(f))!;
    yield* desktop.createMain;
    const exposure = yield* DesktopServerExposure.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
            read: Effect.succeed({
              fake: [{ family: "IPv4", address: "192.0.2.123", internal: false }],
            }),
          }),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("no spawning")),
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no requests")),
          ),
          Layer.succeed(HostProcess.Platform, "darwin"),
        ),
      ),
    );
    const updates = yield* DesktopUpdates.make;
    yield* updates.configure;
    harness.emit("update-downloaded", { version: "1.2.4" });
    yield* settle;
    expect((yield* updates.getState).downloadedVersion).toBe("1.2.4");
    const quit = (way: string = "quit") => {
      log.push(way === "term" ? "TERM requested" : "quit requested");
      if (way === "term") term("SIGTERM");
      else beforeQuit();
    };
    const answer = (response: number) => {
      log.push(response ? "anyway" : "keep");
      reply(response);
    };
    const change = setLocalEnvironmentEnabled.handler(false);
    return {
      state,
      settings,
      exposure,
      lifecycle,
      desktop,
      updates,
      quit,
      answer,
      change,
      stopping: Deferred.await(stop),
      finish: Deferred.succeed(stopped, undefined),
      world,
      main,
      log,
      harness,
    };
  });
  return { layer, setup };
}
type Fixture = Effect.Success<ReturnType<typeof rig>["setup"]>;
function run<E>(
  test: (
    fixture: Fixture,
  ) => Effect.Effect<
    void,
    E,
    | DesktopLifecycle.DesktopLifecycleRuntimeServices
    | DesktopLifecycle.DesktopLifecycle
    | DesktopAppSettings.DesktopAppSettings
  >,
  localEnvironmentEnabled = true,
) {
  const { layer, setup } = rig(localEnvironmentEnabled);
  return Effect.scoped(setup.pipe(Effect.flatMap(test))).pipe(Effect.provide(layer));
}

it.effect("Keep working lets the next quit ask again", () =>
  run(({ main, quit, answer, world, log }) =>
    Effect.gen(function* () {
      main.model.dirty = true;
      quit();
      yield* settle;
      answer(0);
      yield* settle;
      expect(world.ended).toBe(false);
      quit();
      yield* settle;
      answer(1);
      yield* settle;
      expect(world.answers).toEqual(["Quit anyway", "Quit anyway"]);
      expect(world.ended, log.join(" > ")).toBe(true);
    }),
  ),
);

it.effect.each(["quit", "term"])(
  "%s survives an accepted restart if the Mac installer throws",
  (way) =>
    run(({ world, updates, main, quit, answer, stopping, finish, log }) =>
      Effect.gen(function* () {
        world.outcome = "throws";
        const installing = yield* updates.install.pipe(Effect.forkChild);
        yield* stopping;
        main.model.dirty = true;
        quit(way);
        yield* tick(250);
        yield* finish;
        yield* tick(1200);
        expect(world.answers).toEqual(["Restart anyway"]);
        answer(1);
        yield* Fiber.join(installing);
        yield* tick(31000);
        expect(log).toContain("recovered");
        expect(world.ended, log.join(" > ")).toBe(true);
      }),
    ),
);

it.effect.each(["quit", "term"])("%s never reappears after a quick Keep working", (way) =>
  run(({ world, updates, main, quit, answer, stopping, finish, log }) =>
    Effect.gen(function* () {
      const installing = yield* updates.install.pipe(Effect.forkChild);
      yield* stopping;
      main.model.dirty = true;
      quit(way);
      yield* tick(510);
      yield* finish;
      yield* tick(50);
      expect(world.answers).toEqual(["Restart anyway"]);
      answer(0);
      yield* Fiber.join(installing);
      yield* tick(31000);
      expect(world.ended, log.join(" > ")).toBe(false);
    }),
  ),
);

it.effect("a failed Reload sheet is not permission to reload", () =>
  run(({ main, world, desktop, log }) =>
    Effect.gen(function* () {
      main.model.dirty = true;
      world.dialogFails = true;
      yield* desktop.runMainContentsCommand("reload");
      expect(world.answers).toEqual(["Reload anyway"]);
      expect(main.webContents.reload, log.join(" > ")).not.toHaveBeenCalled();
    }),
  ),
);

it.effect.each(["quit", "restart", "auto", "manual"])(
  "%s checks the main window again after a slow second window",
  (way) =>
    run(({ world, main, quit, change, updates, stopping, finish, log }) =>
      Effect.gen(function* () {
        const chat = pageWindow();
        const gate = Promise.withResolvers<void>();
        addChatWindow(chat.window);
        try {
          const draw = () => {
            main.model.dirty = true;
          };
          if (way === "manual" || way === "auto") {
            if (way === "manual") yield* updates.install.pipe(Effect.forkChild);
            else {
              yield* updates.installWhenIdle;
              world.working = 0;
              yield* tick(7000);
            }
            yield* stopping;
          }
          chat.page.addEventListener("t3code:flush-pending-storage", (e) => {
            (e as CustomEvent).detail.waitUntil(gate.promise);
          });
          if (way === "quit") quit();
          else if (way === "restart") yield* change.pipe(Effect.forkChild);
          else yield* finish;
          yield* tick(250);
          expect(main.model.answer.at(-1)).toBe(false);
          expect(world.ended).toBe(false);
          draw();
          gate.resolve();
          yield* tick(100);
          expect(
            world.ended,
            log.join(" > ") + " / main replies " + JSON.stringify(main.model.answer),
          ).toBe(false);
        } finally {
          gate.resolve();
          removeChatWindow(chat.window);
        }
      }),
    ),
);

it.effect("Cmd-W during server stop still hides the Mac window and keeps the drawing", () =>
  run(({ world, main, updates, stopping, finish, log }) =>
    Effect.gen(function* () {
      const installing = yield* updates.install.pipe(Effect.forkChild);
      const draw = () => {
        main.model.dirty = true;
      };
      try {
        yield* stopping;
        draw();
        const preventDefault = vi.fn();
        main.target.emit("close", { preventDefault });
        if (
          !preventDefault.mock.calls.length &&
          main.page.dispatchEvent(new Event("beforeunload", { cancelable: true }))
        ) {
          main.model.destroyed = true;
          main.target.emit("closed");
          log.push("closed by Cmd-W");
        }
        yield* finish;
        yield* tick(100);
        if (world.answers.length) {
          log.push("asked");
        } else yield* Fiber.join(installing);
        expect(main.model.destroyed, log.join(" > ")).toBe(false);
      } finally {
      }
    }),
  ),
);

it.effect(
  "a missing quit callback cannot leave the backend stopped and all future TERM requests ignored",
  () =>
    run(({ world, updates, log, quit, stopping, finish, state }) =>
      Effect.gen(function* () {
        world.outcome = "silent";
        const installing = yield* updates.install.pipe(Effect.forkChild);
        yield* stopping;
        quit("term");
        yield* tick(300);
        yield* finish;
        yield* Fiber.join(installing);
        yield* tick(61000);
        quit("term");
        yield* tick(40000);
        const retry = yield* updates.install;
        expect(
          {
            ended: world.ended,
            active: yield* updates.isInstallActive,
            quitting: yield* Ref.get(state.quitting),
            retry: retry.accepted,
          },
          log.join(" > "),
        ).toMatchObject({ ended: true });
      }),
    ),
);

it.effect.each(["keep", "leave", "timeout"] as const)(
  "a quit over an open reload question while an automatic update waits (%s)",
  (choice) =>
    run(({ desktop, updates, world, main, quit, answer, finish, log }) =>
      Effect.gen(function* () {
        main.model.dirty = true;
        yield* updates.installWhenIdle;
        const reload = yield* desktop.runMainContentsCommand("reload").pipe(Effect.forkChild);
        yield* tick(250);
        expect(world.answers).toEqual(["Reload anyway"]);
        world.working = 0;
        yield* tick(7000);
        expect(log).not.toContain("stopping");
        quit();
        yield* tick(250);
        yield* Fiber.join(reload);
        quit();
        yield* tick(7000);
        expect(world.answers, log.join(" > ")).toEqual(["Reload anyway", "Quit anyway"]);
        expect(main.webContents.reload).not.toHaveBeenCalled();
        expect(world.ended).toBe(false);
        if (choice !== "timeout") answer(choice === "keep" ? 0 : 1);
        yield* tick(31000);
        expect(log).not.toContain("install");
        expect(world.ended, log.join(" > ")).toBe(choice !== "keep");
        if (choice === "keep") {
          expect((yield* updates.getState).installWhenIdle).toEqual({ working: 0 });
          main.model.dirty = false;
          yield* finish;
          yield* tick(9000);
          expect(log.filter((line) => line === "install")).toHaveLength(1);
          expect(world.ended).toBe(true);
        }
      }),
    ),
);

it.effect("falling back to quit when the automatic update is deferred", () =>
  run(({ world, updates, stopping, finish, main, quit, answer, log }) =>
    Effect.gen(function* () {
      yield* updates.installWhenIdle;
      world.working = 0;
      yield* tick(7000);
      yield* stopping;
      main.model.dirty = true;
      quit();
      yield* tick(400);
      yield* finish;
      yield* tick(500);
      expect(world.answers, log.join(" > ")).toEqual(["Quit anyway"]);
      answer(0);
      yield* tick(31000);
      expect(world.ended).toBe(false);
      expect(log).toContain("recovered");
    }),
  ),
);

it.effect.each(["during the question", "while another window saves"])(
  "saves words typed in a chat window %s",
  (kind) =>
    run(({ main, world, log, quit, answer }) =>
      Effect.gen(function* () {
        const chat = pageWindow();
        addChatWindow(chat.window);
        try {
          let written = "first";
          let saved = "";
          chat.page.addEventListener("t3code:flush-pending-storage", () => {
            saved = written;
          });
          if (kind === "during the question") {
            main.model.dirty = true;
            quit();
            yield* tick(1200);
            expect(world.answers).toEqual(["Quit anyway"]);
            written = "first and last words";
            answer(1);
          } else {
            const saving = Promise.withResolvers<void>();
            main.page.addEventListener("t3code:flush-pending-storage", (e) =>
              (e as CustomEvent).detail.waitUntil(saving.promise),
            );
            quit();
            yield* tick(250);
            expect(world.ended).toBe(false);
            written = "first and last words";
            saving.resolve();
          }
          yield* tick(100);
          expect(world.ended, log.join(" > ")).toBe(true);
          expect(saved).toBe("first and last words");
        } finally {
          removeChatWindow(chat.window);
        }
      }),
    ),
);

it.effect("the second check can veto a manual update and a later install still works", () =>
  run(({ main, world, log, updates, stopping, finish, quit, answer }) =>
    Effect.gen(function* () {
      const installing = yield* updates.install.pipe(Effect.forkChild);
      yield* stopping;
      main.model.dirty = true;
      quit();
      yield* tick(500);
      yield* finish;
      yield* tick(1000);
      answer(0);
      yield* Fiber.join(installing);
      yield* tick(500);
      expect(world.ended).toBe(false);
      expect(world.answers).toEqual(["Restart anyway"]);
      main.model.dirty = false;
      yield* updates.install;
      yield* tick(500);
      expect(world.ended, log.join(" > ")).toBe(true);
    }),
  ),
);

it.effect("failed install cannot switch on the local backend in a remote-only app", () =>
  run(
    ({ settings, updates, world, finish, log, harness }) =>
      Effect.gen(function* () {
        expect((yield* settings.get).localEnvironmentEnabled).toBe(false);
        world.outcome = "throws";
        yield* finish;
        yield* updates.installWhenIdle;
        expect((yield* updates.getState).errorContext).toBe("install");
        expect((yield* settings.get).localEnvironmentEnabled).toBe(false);
        expect(harness.installSteps, log.join(" > ")).not.toContain("startBackend");
      }),
    false,
  ),
);

it.effect(
  "a stalled window settings write during install cannot swallow even repeated quit and TERM",
  () =>
    run(({ world, settings, updates, stopping, finish, quit, log }) =>
      Effect.gen(function* () {
        const write = Deferred.makeUnsafe<void>();
        const waiting = Deferred.makeUnsafe<void>();
        const save = settings.setMainWindowBounds;
        const spy = vi
          .spyOn(settings, "setMainWindowBounds")
          .mockImplementation((...args) =>
            Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Deferred.await(write)),
              Effect.andThen(save(...args)),
            ),
          );
        const installing = yield* updates.install.pipe(Effect.forkChild);
        try {
          yield* stopping;
          quit();
          yield* finish;
          yield* Deferred.await(waiting);
          yield* tick(15000);
          quit();
          yield* tick(30000);
          quit("term");
          yield* tick(60000);
          expect(world.ended, log.join(" > ")).toBe(true);
        } finally {
          spy.mockRestore();
          yield* Deferred.succeed(write, undefined);
          yield* Fiber.join(installing);
          yield* tick(200);
        }
      }),
    ),
);

it.effect("Cancel during the automatic update's first save is still early enough", () =>
  run(({ updates, world, main, log, state, finish }) =>
    Effect.gen(function* () {
      const saving = Promise.withResolvers<void>();
      main.page.addEventListener("t3code:flush-pending-storage", (e) =>
        (e as CustomEvent).detail.waitUntil(saving.promise),
      );
      yield* updates.installWhenIdle;
      world.working = 0;
      yield* tick(7200);
      expect(main.model.flushes).toBe(1);
      expect((yield* updates.getState).installWhenIdle).toEqual({ working: 0 });
      log.push("Cancel");
      const cancel = yield* updates.cancelInstallWhenIdle.pipe(Effect.forkChild);
      yield* tick(150);
      expect(yield* Ref.get(state.preparingUpdate)).toBe(false);
      expect(log).not.toContain("stopping");
      yield* finish;
      saving.resolve();
      yield* tick(500);
      yield* Fiber.join(cancel);
      expect(world.ended, log.join(" > ")).toBe(false);
    }),
  ),
);

it.effect.each(["network", "tailscale", "local", "network plus local"])(
  "%s survives Quit anyway and rolls back on Keep working",
  (kind) =>
    run(({ settings, main, quit, answer, world, log, exposure, change }) =>
      Effect.gen(function* () {
        yield* settings.setServerExposureMode("network-accessible");
        yield* settings.setTailscaleServe({ enabled: true, port: Option.some(54321) });
        yield* exposure.configureFromSettings({ port: 4150 });
        const net = setServerExposureMode
          .handler("local-only")
          .pipe(Effect.provideService(DesktopServerExposure.DesktopServerExposure, exposure));
        const tail = setTailscaleServeEnabled
          .handler({ enabled: false })
          .pipe(Effect.provideService(DesktopServerExposure.DesktopServerExposure, exposure));
        main.model.dirty = true;
        for (const choice of [0, 1]) {
          const edits =
            kind === "network"
              ? [net]
              : kind === "tailscale"
                ? [tail]
                : kind === "local"
                  ? [change]
                  : [net, change];
          const calls = yield* Effect.all(edits, { concurrency: "unbounded" }).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          quit();
          yield* tick(300);
          expect(world.answers.at(-1)).toBe("Quit anyway");
          answer(choice);
          yield* tick(700);
          yield* Fiber.join(calls);
          const result = yield* settings.get;
          expect(result.serverExposureMode, log.join(" > ")).toBe(
            choice && kind.startsWith("network") ? "local-only" : "network-accessible",
          );
          expect(result.tailscaleServeEnabled).toBe(!(choice && kind === "tailscale"));
          expect(result.tailscaleServePort).toBe(54321);
          expect(result.localEnvironmentEnabled).toBe(!(choice && kind.endsWith("local")));
          expect(world.ended).toBe(choice === 1);
        }
      }),
    ),
);

it.effect(
  "the release timer for a completed Command-Q hold cannot undo Keep working on the update sheet",
  () =>
    run(({ updates, stopping, finish, main, world, log, answer }) =>
      Effect.gen(function* () {
        const installing = yield* updates.install.pipe(Effect.forkChild);
        yield* stopping;
        main.model.dirty = true;
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        const key = (type: string, isAutoRepeat = false) =>
          main.webContents.emit(
            "before-input-event",
            { preventDefault() {} },
            { type, key: "q", meta: true, isAutoRepeat },
          );
        try {
          key("keyDown");
          yield* settle;
          for (let i = 0; i < 12; i++) {
            vi.advanceTimersByTime(100);
            key("keyDown", true);
          }
          yield* tick(1200);
          yield* finish;
          yield* tick(350);
          expect(world.answers).toEqual(["Restart anyway"]);
          answer(0);
          yield* Fiber.join(installing);
          // No further Q input. The shortcut fires when its 600ms quiet period expires.
          vi.advanceTimersByTime(610);
          yield* tick(31000);
          expect(world.ended, log.join(" > ")).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      }),
    ),
);

it.effect.each(["reload", "restart", "quit"])("unattended %s follows the 30-second rule", (kind) =>
  run(({ main, world, quit, change, desktop, state }) =>
    Effect.gen(function* () {
      main.model.dirty = true;
      if (kind === "quit") quit();
      else if (kind === "restart") yield* change.pipe(Effect.forkChild);
      else yield* desktop.runMainContentsCommand("reload").pipe(Effect.forkChild);
      yield* tick(29000);
      expect(world.ended).toBe(false);
      expect(yield* Ref.get(state.workflowQuestion)).not.toBeNull();
      yield* tick(1500);
      expect(yield* Ref.get(state.workflowQuestion)).toBeNull();
      expect(world.ended).toBe(kind !== "reload");
      expect(main.webContents.reload).not.toHaveBeenCalled();
    }),
  ),
);

it.effect.each(["full screen", "minimized", "hidden"])(
  "Keep working restores %s windows and the next reload asks",
  (kind) =>
    run(({ main, world, answer, state, desktop }) =>
      Effect.gen(function* () {
        const chat = pageWindow();
        main.model.dirty = true;
        main.target.isMinimized = () => kind === "minimized";
        main.target.isVisible = () => kind !== "hidden";
        chat.target.isFullScreen = () => kind === "full screen";
        addChatWindow(chat.window);
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        try {
          const q = (isAutoRepeat: boolean) =>
            main.webContents.emit(
              "before-input-event",
              { preventDefault() {} },
              { type: "keyDown", key: "q", meta: true, isAutoRepeat },
            );
          q(false);
          yield* settle;
          for (let i = 0; i < 12; i++) {
            vi.advanceTimersByTime(100);
            q(true);
          }
          expect(chat.target.setOpacity).toHaveBeenLastCalledWith(0);
          vi.advanceTimersByTime(605);
          yield* tick(1000);
          expect(world.answers).toEqual(["Quit anyway"]);
          if (kind === "minimized") expect(main.target.restore).toHaveBeenCalled();
          if (kind === "hidden") expect(main.target.show).toHaveBeenCalled();
          if (kind === "full screen")
            expect(chat.target.setFullScreen).toHaveBeenLastCalledWith(false);
          answer(0);
          yield* tick(500);
          expect(state.pendingQuitWindows.size).toBe(0);
          if (kind === "full screen")
            expect(chat.target.setFullScreen).toHaveBeenLastCalledWith(true);
          expect(chat.target.setOpacity).toHaveBeenLastCalledWith(1);
          const reload = yield* desktop.runMainContentsCommand("reload").pipe(Effect.forkChild);
          yield* settle;
          expect(world.answers.at(-1)).toBe("Reload anyway");
          answer(0);
          yield* Fiber.join(reload);
          expect(world.ended).toBe(false);
        } finally {
          vi.useRealTimers();
          removeChatWindow(chat.window);
        }
      }),
    ),
);

it.effect.each(["quit", "term"])("repeated %s does not cut a normal 6s stop short", (way) =>
  run(({ world, updates, quit, log, finish }) =>
    Effect.gen(function* () {
      // A shutdown and the updater share one backend. The first stop starts its six-second clock.
      const backend = yield* Effect.cached(
        Effect.gen(function* () {
          log.push("backend stop starts");
          yield* Effect.sleep(6000);
          log.push("backend gone");
        }),
      );
      world.delayWrite = 5000;
      world.stopDuration = backend;
      world.shuttingDown = backend;
      yield* finish;
      const install = yield* updates.install.pipe(Effect.forkChild);
      yield* tick(50);
      expect(log).toContain("writing record");
      quit(way);
      yield* tick(10050);
      expect(log).toContain("backend stop starts");
      if (!world.ended) quit(way);
      yield* tick(10);
      const early = world.ended && !log.includes("backend gone");
      const evidence = log.join(" > ");
      yield* tick(1200);
      yield* Fiber.join(install);
      expect(early, evidence).toBe(false);
      expect(world.ended).toBe(true);
    }),
  ),
);

it.effect.each([
  ["quit", 0],
  ["term", 0],
  ["quit", 150],
  ["term", 150],
] as const)("a new %s belongs to the second install (retry delay %i ms)", ([way, delay]) =>
  run(({ world, updates, quit, log, main, answer, stopping, finish, state }) =>
    Effect.gen(function* () {
      const first = yield* updates.install.pipe(Effect.forkChild);
      yield* stopping;
      main.model.dirty = true;
      quit(way);
      yield* tick(10);
      yield* finish;
      yield* tick(10);
      expect(world.answers).toEqual(["Restart anyway"]);
      answer(0);
      yield* Fiber.join(first);
      expect(yield* Ref.get(state.keptWorking)).toBe(1);
      if (delay) yield* tick(delay);
      main.model.dirty = false;
      world.outcome = "throws";
      world.stopDuration = Effect.sleep(1600);
      const second = yield* updates.install.pipe(Effect.forkChild);
      yield* tick(20);
      expect(yield* Ref.get(state.preparingUpdate)).toBe(true);
      yield* tick(700);
      quit(way);
      yield* tick(1100);
      yield* Fiber.join(second);
      yield* tick(32000);
      expect(world.ended, log.join(" > ")).toBe(true);
    }),
  ),
);

it.effect.each(["quit", "restart"])(
  "%s saves new words in the only window during its own save",
  (way) =>
    run(({ world, main, quit, change, log }) =>
      Effect.gen(function* () {
        const wait = Promise.withResolvers<void>();
        let typed = "first",
          saved = "";
        main.page.addEventListener("t3code:flush-pending-storage", (e) => {
          saved = typed;
          (e as CustomEvent).detail.waitUntil(wait.promise);
        });
        if (way === "quit") quit();
        else yield* change.pipe(Effect.forkChild);
        yield* tick(250);
        expect(saved).toBe("first");
        typed = "first plus latest";
        wait.resolve();
        yield* tick(50);
        expect(world.ended, log.join(" > ")).toBe(true);
        expect(saved).toBe(typed);
      }),
    ),
);

it.effect.each(["quit", "restart"])("%s keeps the draft typed while a late drawing saves", (way) =>
  run(({ world, main, quit, change, log }) =>
    Effect.gen(function* () {
      const chat = pageWindow();
      const first = Promise.withResolvers<void>();
      const drawing = Promise.withResolvers<void>();
      let typed = "first",
        saved = "";
      addChatWindow(chat.window);
      try {
        chat.page.addEventListener("t3code:flush-pending-storage", (e) => {
          saved = typed;
          (e as CustomEvent).detail.waitUntil(first.promise);
        });
        main.page.addEventListener("t3code:flush-pending-storage", (e) => {
          if (main.model.dirty) (e as CustomEvent).detail.waitUntil(drawing.promise);
        });
        if (way === "quit") quit();
        else yield* change.pipe(Effect.forkChild);
        yield* tick(120);
        expect(main.model.answer).toEqual([false]);
        main.model.dirty = true;
        first.resolve();
        yield* tick(200);
        expect(main.model.answer).toEqual([false, true]);
        expect(world.ended).toBe(false);
        typed = "first plus last";
        main.model.dirty = false;
        drawing.resolve();
        yield* tick(50);
        expect(world.ended, log.join(" > ")).toBe(true);
        expect(saved).toBe(typed);
      } finally {
        first.resolve();
        drawing.resolve();
        removeChatWindow(chat.window);
      }
    }),
  ),
);

it.effect.each(["quit", "term"])(
  "%s during a manual update with Cmd-W in full screen reveals the question",
  (way) =>
    run(({ world, main, updates, stopping, finish, log, quit, answer }) =>
      Effect.gen(function* () {
        let visible = true;
        main.target.isFullScreen = () => true;
        main.target.isVisible = () => visible;
        main.target.hide.mockImplementation(() => {
          visible = false;
        });
        main.target.show.mockImplementation(() => {
          visible = true;
        });
        const install = yield* updates.install.pipe(Effect.forkChild);
        yield* stopping;
        main.model.dirty = true;
        quit(way);
        main.target.emit("close", { preventDefault() {} });
        expect(main.target.setFullScreen).toHaveBeenCalledWith(false);
        yield* finish;
        yield* tick(100);
        expect(world.answers).toEqual(["Restart anyway"]);
        main.target.isFullScreen = () => false;
        main.target.emit("leave-full-screen");
        yield* tick(500);
        const questionVisible = visible;
        if (visible) answer(0);
        else yield* tick(30500);
        yield* Fiber.join(install);
        yield* tick(500);
        expect({ questionVisible, ended: world.ended }, log.join(" > ")).toEqual({
          questionVisible: true,
          ended: false,
        });
      }),
    ),
);

it.effect.each(["quit", "restart", "manual"])(
  "%s keeps a confirmed dirty result if the third pass times out",
  (way) =>
    run(({ world, main, quit, change, updates, finish, stopping, log, answer, state }) =>
      Effect.gen(function* () {
        const chat = pageWindow();
        addChatWindow(chat.window);
        const gate = Promise.withResolvers<void>();
        const delayed = Promise.withResolvers<void>();
        try {
          if (way === "manual") {
            yield* updates.install.pipe(Effect.forkChild);
            yield* stopping;
          }
          const execute = main.webContents.executeJavaScript;
          const start = main.model.flushes;
          main.webContents.executeJavaScript = async (script) => {
            if (main.model.flushes >= start + 2) await delayed.promise;
            return execute(script);
          };
          chat.page.addEventListener("t3code:flush-pending-storage", (e) =>
            (e as CustomEvent).detail.waitUntil(gate.promise),
          );
          if (way === "quit") quit();
          else if (way === "restart") yield* change.pipe(Effect.forkChild);
          else yield* finish;
          yield* tick(200);
          expect(main.model.answer.at(-1)).toBe(false);
          main.model.dirty = true;
          gate.resolve();
          yield* tick(50);
          expect(main.model.answer.slice(-2)).toEqual([false, true]);
          yield* tick(800);
          const warning = Ref.getUnsafe(state.workflowQuestion);
          const snapshot = [warning?.leaving, log.includes("install"), world.ended];
          delayed.resolve();
          if (warning) answer(0);
          yield* tick(1200);
          expect(snapshot, log.join(" > ")).toEqual([
            way === "quit" ? "quit" : "restart",
            false,
            false,
          ]);
        } finally {
          gate.resolve();
          delayed.resolve();
          removeChatWindow(chat.window);
        }
      }),
    ),
);

it.effect(
  "after a long Keep working a first quit in a new install must wait for its own stop",
  () =>
    run(({ world, updates, stopping, finish, main, log, answer, quit, state }) =>
      Effect.gen(function* () {
        const first = yield* updates.install.pipe(Effect.forkChild);
        yield* stopping;
        main.model.dirty = true;
        quit();
        yield* finish;
        yield* tick(12020);
        expect(world.answers).toEqual(["Restart anyway"]);
        answer(0);
        yield* Fiber.join(first);
        expect(yield* Ref.get(state.keptWorking)).toBe(1);
        main.model.dirty = false;
        world.stopDuration = Effect.sleep(4000);
        const second = yield* updates.install.pipe(Effect.forkChild);
        yield* tick(50);
        expect(yield* Ref.get(state.preparingUpdate)).toBe(true);
        yield* tick(1800);
        quit();
        yield* tick(100);
        const early = world.ended;
        const evidence = log.join(" > ");
        yield* tick(2500);
        yield* Fiber.join(second);
        expect(early, evidence).toBe(false);
      }),
    ),
);

it.effect.each([200, 300])(
  "a %i ms answer to the second auto check should defer before stopping",
  (ms) =>
    run(({ updates, world, main, finish, log }) =>
      Effect.gen(function* () {
        const chat = pageWindow();
        addChatWindow(chat.window);
        const gate = Promise.withResolvers<void>();
        const slow = Promise.withResolvers<void>();
        const script = main.webContents.executeJavaScript;
        let second = false;
        try {
          main.webContents.executeJavaScript = async (code) => {
            if (main.model.flushes === 1 && !second) {
              second = true;
              await slow.promise;
            }
            return script(code);
          };
          chat.page.addEventListener("t3code:flush-pending-storage", (e) =>
            (e as CustomEvent).detail.waitUntil(gate.promise),
          );
          yield* updates.installWhenIdle;
          world.working = 0;
          yield* tick(7100);
          expect(main.model.answer).toEqual([false]);
          main.model.dirty = true;
          gate.resolve();
          yield* tick(ms);
          expect(second).toBe(true);
          slow.resolve();
          yield* tick(30);
          expect(main.model.answer.at(-1)).toBe(true);
          yield* finish;
          yield* tick(200);
          yield* updates.cancelInstallWhenIdle;
          expect(world.ended).toBe(false);
          expect(log).not.toContain("stopping");
        } finally {
          gate.resolve();
          slow.resolve();
          removeChatWindow(chat.window);
        }
      }),
    ),
);
