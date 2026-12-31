import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import { DesktopSnapShotId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import * as NodeEvents from "node:events";
import { vi } from "vite-plus/test";

const nativeHistory = vi.hoisted(() => ({
  focusedContents: null as Electron.WebContents | null,
  send: vi.fn(),
}));
vi.mock("electron", () => ({
  Menu: { sendActionToFirstResponder: nativeHistory.send },
  webContents: { getFocusedWebContents: () => nativeHistory.focusedContents },
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/1.2.3"),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ]),
  },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import { addChatWindow, removeChatWindow } from "../electron/chatWindows.ts";
import { QUIT_HOLD_DURATION_MS } from "./QuitHold.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  MENU_ACTION_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WINDOW_FOCUS_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  let zoomLevel = 0;
  const webContents = {
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "t3code-dev://app/"),
    getZoomLevel: vi.fn(() => zoomLevel),
    getZoomFactor: vi.fn(() => 1.2 ** zoomLevel),
    setZoomLevel: vi.fn((level: number) => {
      zoomLevel = level;
    }),
    isLoadingMainFrame: vi.fn(() => false),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn<(eventName: string, listener: (...args: readonly unknown[]) => void) => void>(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    getBackgroundThrottling: vi.fn(() => true),
    setBackgroundThrottling: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    toggleDevTools: vi.fn(),
  };

  const window = {
    close: vi.fn(),
    focus: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    hide: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setFullScreen: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    hide: window.hide,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    isVisible: window.isVisible,
    getBackgroundThrottling: webContents.getBackgroundThrottling,
    loadURL: window.loadURL,
    maximize: window.maximize,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    reloadIgnoringCache: webContents.reloadIgnoringCache,
    toggleDevTools: webContents.toggleDevTools,
    send: webContents.send,
    setZoomLevel: webContents.setZoomLevel,
    setWindowButtonPosition: window.setWindowButtonPosition,
    setBackgroundThrottling: webContents.setBackgroundThrottling,
    setAutoHideCursor: window.setAutoHideCursor,
    setFullScreen: window.setFullScreen,
    setOpacity: window.setOpacity,
    webContentsListeners,
    webContentsOnce: webContents.once,
    windowListeners,
  };
}

const layerDesktopClientSettings = Layer.mock(DesktopClientSettings.DesktopClientSettings)({
  get: Effect.succeedNone,
});

const layerElectronApp = Layer.mock(ElectronApp.ElectronApp)({
  quit: Effect.void,
});

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const layerDesktopServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerElectronMenu = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate: () => Effect.void,
  showContextMenu: () => Effect.succeedNone,
} satisfies ElectronMenu.ElectronMenu["Service"]);

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronTheme["Service"]);

const layerDesktopEnvironment = DesktopEnvironment.layer(environmentInput).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      DesktopConfig.layerTest({
        T3CODE_PORT: "3773",
        VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
      }),
    ),
  ),
);

const layerPackagedEnvironment = (platform: NodeJS.Platform) =>
  DesktopEnvironment.layer({ ...environmentInput, platform, isPackaged: true }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_PORT: "3773" })),
    ),
  );

/** As it is once the app has registered its page's address. */
const layerStartedDesktopState = Layer.tap(DesktopState.layer, (context) =>
  Deferred.succeed(Context.get(context, DesktopState.DesktopState).windowsCanOpen, undefined),
);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function layerTest(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
  readonly copiedTexts?: string[];
  readonly onPopupTemplate?: (input: ElectronMenu.ElectronMenuTemplateInput) => Effect.Effect<void>;
  readonly previewZoomReapplies?: number[];
  readonly registeredOrigins?: string[];
  readonly registeredRoles?: unknown[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly focusedWindow?: Electron.BrowserWindow;
  /** Open windows with a look of their own, newer than the app's: a sign-in popup, a capture. */
  readonly otherWindows?: ReadonlyArray<Electron.BrowserWindow>;
  /** The installed app, which brings its own page; a development run by default. */
  readonly packaged?: boolean;
  /** The system of an installed app; a Mac by default. */
  readonly platform?: NodeJS.Platform;
  /** The app is still starting: its page's address does not exist yet. */
  readonly starting?: boolean;
  readonly answer?: () => number;
  readonly beforeAnswer?: Effect.Effect<void>;
  readonly app?: Layer.Layer<ElectronApp.ElectronApp>;
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const layerDesktopAppSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setChatWindows: (chatWindows, lastChatWindowBounds) =>
      Effect.sync(() => {
        desktopSettings = { ...desktopSettings, chatWindows, lastChatWindowBounds };
        return { settings: desktopSettings, changed: true };
      }),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setUpdateChannel: () => Effect.die("unexpected update channel change"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst:
      input.focusedWindow === undefined
        ? Ref.get(input.mainWindow)
        : Effect.succeedSome(input.focusedWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) =>
      Effect.forEach([...(input.otherWindows ?? []), input.window], sync, { discard: true }),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return DesktopWindow.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDesktopAssets,
        Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
          register: () => Effect.void,
          recordMetrics: () => Effect.void,
          shutdown: Effect.void,
        }),
        input.packaged
          ? layerPackagedEnvironment(input.platform ?? environmentInput.platform)
          : layerDesktopEnvironment,
        layerDesktopAppSettings,
        layerDesktopClientSettings,
        layerDesktopServerExposure,
        input.app ?? layerElectronApp,
        Layer.mock(ElectronDialog.ElectronDialog)({
          showMessageBox: () =>
            Effect.map(input.beforeAnswer ?? Effect.void, () => ({
              response: input.answer?.() ?? 0,
              checkboxChecked: false,
            })),
        }),
        Layer.succeed(ElectronMenu.ElectronMenu, {
          setApplicationMenu: () => Effect.void,
          showContextMenu: () => Effect.succeedNone,
          popupTemplate: input.onPopupTemplate ?? (() => Effect.void),
        }),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(true),
          copyText: (text) =>
            Effect.sync(() => {
              input.copiedTexts?.push(text);
            }),
        } satisfies ElectronShell.ElectronShell["Service"]),
        layerElectronTheme,
        layerElectronWindow,
        Layer.mock(DesktopIpc.DesktopIpc)({
          isTrustedEvent: () => false,
          registerWindow: (_window, options) =>
            Effect.sync(() => {
              input.registeredOrigins?.push(options.allowedOriginUrl);
              input.registeredRoles?.push(options.role);
            }),
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: () => Effect.void,
          prepareWebview: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
          getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          reapplyZoom: () =>
            Effect.sync(() => {
              input.previewZoomReapplies?.push(input.window.webContents.getZoomLevel());
            }),
        }),
      ),
    ),
    Layer.provideMerge(input.starting ? DesktopState.layer : layerStartedDesktopState),
  );
}

// Builds a DesktopWindow over a fake ElectronWindow whose `create` returns the
// given outcomes in order (null => simulated open failure), and whose
// currentMainOrFirst mirrors the real fallback to the first live window (the
// splash, before any main is registered). Reveal targets are recorded so tests
// can assert what activation actually surfaced.
const makeSplashScenario = (createOutcomes: readonly (Electron.BrowserWindow | null)[]) =>
  Effect.gen(function* () {
    const createdWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const createCalls = yield* Ref.make(0);
    const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
    const revealedWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const fallbackWindow = createOutcomes.find(
      (window): window is Electron.BrowserWindow => window !== null,
    );

    const currentMainOrFirst = Effect.gen(function* () {
      const registered = yield* Ref.get(mainWindow);
      if (Option.isSome(registered)) {
        return registered;
      }
      const created = yield* Ref.get(createdWindows);
      return Option.fromNullishOr(created[0] ?? null);
    });

    const electronWindowShape = {
      create: () =>
        Effect.gen(function* () {
          const index = yield* Ref.getAndUpdate(createCalls, (count) => count + 1);
          const outcome = createOutcomes[index] ?? null;
          if (outcome === null) {
            return yield* new ElectronWindow.ElectronWindowCreateError({
              options: {
                title: null,
                width: null,
                height: null,
                minWidth: null,
                minHeight: null,
                show: null,
                modal: null,
                frame: null,
                transparent: null,
                backgroundColor: null,
                webPreferences: {
                  preload: null,
                  partition: null,
                  backgroundThrottling: null,
                  sandbox: null,
                  contextIsolation: null,
                  nodeIntegration: null,
                  webviewTag: null,
                },
              },
              cause: new Error("simulated window-open failure"),
            });
          }
          yield* Ref.update(createdWindows, (windows) => [...windows, outcome]);
          return outcome;
        }),
      main: Ref.get(mainWindow),
      currentMainOrFirst,
      focusedMainOrFirst: currentMainOrFirst,
      setMain: (window) => Ref.set(mainWindow, Option.some(window)),
      clearMain: () => Ref.set(mainWindow, Option.none()),
      prepareReveal: () => Effect.succeed(false),
      reveal: (window) => Ref.update(revealedWindows, (windows) => [...windows, window]),
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: (sync) => (fallbackWindow ? sync(fallbackWindow) : Effect.void),
    } satisfies ElectronWindow.ElectronWindow["Service"];

    const layer = DesktopWindow.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerDesktopAssets,
          Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
            register: () => Effect.void,
            recordMetrics: () => Effect.void,
            shutdown: Effect.void,
          }),
          layerDesktopEnvironment,
          DesktopAppSettings.layerTest(),
          layerDesktopClientSettings,
          layerDesktopServerExposure,
          layerStartedDesktopState,
          layerElectronApp,
          Layer.mock(ElectronDialog.ElectronDialog)({}),
          layerElectronMenu,
          Layer.succeed(ElectronShell.ElectronShell, {
            openExternal: () => Effect.succeed(true),
            openSystemSettings: () => Effect.succeed(true),
            copyText: () => Effect.void,
          } satisfies ElectronShell.ElectronShell["Service"]),
          layerElectronTheme,
          Layer.succeed(ElectronWindow.ElectronWindow, electronWindowShape),
          Layer.mock(DesktopIpc.DesktopIpc)({
            registerWindow: () => Effect.void,
            isTrustedEvent: () => false,
          }),
          Layer.mock(PreviewPasskeys.PreviewPasskeys)({
            bridgeEnabled: false,
            installSessionHandlers: () => {},
            attachGuest: () => () => {},
          }),
          Layer.mock(PreviewManager.PreviewManager)({
            getBrowserSession: () => Effect.succeed({} as Electron.Session),
            setMainWindow: () => Effect.void,
            isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
            getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          }),
        ),
      ),
    );

    return { layer, createCalls, mainWindow, revealedWindows } as const;
  });

const captureOne = DesktopSnapShotId.make("11111111-1111-4111-8111-111111111111");
const captureTwo = DesktopSnapShotId.make("22222222-2222-4222-8222-222222222222");

describe("DesktopWindow", () => {
  it.effect("shows native context menus for browser guests and sign-in popups", () =>
    Effect.gen(function* () {
      const host = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      let focusedContents: unknown = host.window.webContents;
      const makeContents = () => {
        const contents = Object.assign(new NodeEvents.EventEmitter(), {
          mainFrame: {
            routingId: 7,
            isDestroyed: vi.fn(() => false),
          } as unknown as Electron.WebFrameMain,
          isDestroyed: vi.fn(() => false),
          focus: vi.fn(() => {
            focusedContents = contents;
          }),
          copyImageAt: vi.fn(),
          replaceMisspelling: vi.fn(),
        });
        return contents;
      };
      const guest = makeContents();
      const popupContents = makeContents();
      const popupWindow = { ...popup.window, webContents: popupContents };
      const menus = yield* Queue.unbounded<{
        input: ElectronMenu.ElectronMenuTemplateInput;
        focusedContents: unknown;
      }>();
      const copiedTexts: string[] = [];
      const layer = layerTest({
        window: host.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        copiedTexts,
        onPopupTemplate: (input) =>
          Queue.offer(menus, { input, focusedContents }).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const attach = host.webContentsListeners.get("did-attach-webview");
        assert.isDefined(attach);
        attach({}, guest);
        attach({}, guest);
        guest.emit("did-create-window", popupWindow);
        guest.emit("did-create-window", popupWindow);

        const hostContents = host.window.webContents;
        host.webContentsListeners.get("context-menu")!(
          { preventDefault: vi.fn() },
          {
            isEditable: true,
            editFlags: { canEditRichly: true, canUndo: false, canRedo: false, canPaste: true },
            linkURL: "",
          },
        );
        const composerMenu = (yield* Queue.take(menus)).input;
        nativeHistory.focusedContents = hostContents;
        for (const label of ["Undo", "Redo", "Paste as Text"]) {
          const item = composerMenu.template.find((item) => item.label === label);
          assert.isDefined(item?.click);
          item.click({} as Electron.MenuItem, host.window, {} as Electron.KeyboardEvent);
        }
        nativeHistory.focusedContents = null;
        assert.deepEqual(
          host.send.mock.calls,
          ["undo", "redo", "paste-as-text"].map((action) => [MENU_ACTION_CHANNEL, action]),
        );

        for (const [contents, owner] of [
          [guest, host.window],
          [popupContents, popupWindow],
        ] as const) {
          const frame = { routingId: 7 } as Electron.WebFrameMain;
          const preventDefault = vi.fn();
          const params = {
            frame,
            x: 12,
            y: 34,
            misspelledWord: "helo",
            dictionarySuggestions: ["hello"],
            linkURL: "",
            mediaType: "none",
            editFlags: { canCut: false, canCopy: true, canPaste: true, canSelectAll: true },
          };
          focusedContents = host.window.webContents;
          contents.emit("context-menu", { preventDefault }, params);
          const menu = yield* Queue.take(menus);
          assert.strictEqual(menu.input.window, owner);
          assert.strictEqual(menu.input.frame, frame);
          assert.strictEqual(menu.focusedContents, contents);
          assert.equal(preventDefault.mock.calls.length, 1);
          assert.deepEqual(
            menu.input.template.filter((item) => item.role),
            [
              { role: "cut", enabled: false },
              { role: "copy", enabled: true },
              { role: "paste", enabled: true },
              { role: "selectAll", enabled: true },
            ],
          );
          contents.emit(
            "context-menu",
            { preventDefault },
            {
              ...params,
              isEditable: true,
              editFlags: { ...params.editFlags, canUndo: true, canRedo: false, canDelete: true },
            },
          );
          const fieldMenu = (yield* Queue.take(menus)).input;
          assert.deepEqual(
            fieldMenu.template.filter((item) => item.role).map((item) => [item.role, item.enabled]),
            [
              ["undo", true],
              ["redo", false],
              ["cut", false],
              ["copy", true],
              ["paste", true],
              ["pasteAndMatchStyle", true],
              ["delete", true],
              ["selectAll", true],
            ],
          );
          const correction = menu.input.template.find((item) => item.label === "hello");
          assert.isDefined(correction?.click);
          correction.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
          assert.deepEqual(contents.replaceMisspelling.mock.calls, [["hello"]]);

          contents.emit(
            "context-menu",
            { preventDefault },
            {
              ...params,
              frame: contents.mainFrame,
              misspelledWord: "",
              dictionarySuggestions: [],
              mediaType: "image",
              linkURL: "https://example.com/image.png",
            },
          );
          const imageMenu = (yield* Queue.take(menus)).input;
          assert.strictEqual(imageMenu.frame, contents.mainFrame);
          const copyImage = imageMenu.template.find((item) => item.label === "Copy Image");
          const copyLink = imageMenu.template.find((item) => item.label === "Copy Link");
          assert.isDefined(copyImage?.click);
          assert.isDefined(copyLink?.click);
          copyImage.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
          copyLink.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
          assert.deepEqual(contents.copyImageAt.mock.calls, [[12, 34]]);
          assert.equal(copiedTexts.at(-1), "https://example.com/image.png");

          contents.isDestroyed.mockReturnValue(true);
          correction.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
          copyImage.click({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
          assert.equal(contents.replaceMisspelling.mock.calls.length, 1);
          assert.equal(contents.copyImageAt.mock.calls.length, 1);
          assert.equal(yield* Queue.size(menus), 0);
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it("leaves fullscreen before concealing a pending quit", () => {
    const fakeWindow = makeFakeBrowserWindow();

    DesktopWindow.concealPendingQuitWindow(fakeWindow.window);
    assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0]]);

    fakeWindow.setOpacity.mockClear();
    fakeWindow.isFullScreen.mockReturnValue(true);
    DesktopWindow.concealPendingQuitWindow(fakeWindow.window);
    assert.deepEqual(fakeWindow.setFullScreen.mock.calls, [[false]]);
    assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0]]);

    fakeWindow.setOpacity.mockClear();
    fakeWindow.isFullScreen.mockReturnValue(false);
    fakeWindow.isDestroyed.mockReturnValue(true);
    DesktopWindow.concealPendingQuitWindow(fakeWindow.window);
    assert.equal(fakeWindow.setOpacity.mock.calls.length, 0);
  });

  it.effect.each(["main", "chat"])(
    "a held quit from the %s window restores both windows and needs one answer on the next try",
    (from) =>
      Effect.gen(function* () {
        const main = makeFakeBrowserWindow();
        const chat = makeFakeBrowserWindow();
        const opacity = [1, 1];
        main.setOpacity.mockImplementation((value: number) => {
          opacity[0] = value;
        });
        chat.setOpacity.mockImplementation((value: number) => {
          opacity[1] = value;
        });
        chat.isFullScreen.mockReturnValue(true);
        Object.assign(main.window.webContents, {
          executeJavaScript: async () => true,
          session: { flushStorageData: () => {} },
        });
        let beforeQuit: ((event: Electron.Event) => void) | undefined;
        const questions: number[][] = [];
        const firstAnswer = yield* Deferred.make<void>();
        let quits = 0;
        let veto = true;
        let failed = false;
        const app = Layer.mock(ElectronApp.ElectronApp)({
          on: (name, listener) =>
            Effect.sync(() => {
              if (name === "before-quit")
                beforeQuit = listener as unknown as (event: Electron.Event) => void;
            }),
          onBeforeQuitForUpdate: () => Effect.void,
          quit: Effect.sync(() => {
            if (failed) throw new Error("quit refused");
            if (veto) return;
            let stopped = false;
            beforeQuit!({
              preventDefault: () => {
                stopped = true;
              },
            } as Electron.Event);
            if (!stopped) quits++;
          }),
        });
        const focused = from === "main" ? main : chat;
        const layer = layerTest({
          window: focused.window,
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(
            from === "main" ? Option.none() : Option.some(main.window),
          ),
          createCount: yield* Ref.make(0),
          app,
          beforeAnswer: Deferred.await(firstAnswer),
          answer: () => {
            questions.push([...opacity]);
            return questions.length === 1 ? 0 : 1;
          },
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const windows = yield* DesktopWindow.DesktopWindow;
            yield* (yield* DesktopLifecycle.DesktopLifecycle).register;
            if (from === "chat")
              yield* windows.chatWindows.open({ environmentId: "here", threadId: "chat" });
            else yield* windows.handleBackendReady(new URL("http://127.0.0.1:4173"));
            const beforeInput = focused.webContentsListeners.get("before-input-event")!;
            let time = 10000;
            const now = vi.spyOn(Date, "now").mockImplementation(() => time);
            const q = { key: "q", type: "keyDown", meta: true, isAutoRepeat: false };
            const event = { preventDefault: () => {} };
            const press = Effect.gen(function* () {
              beforeInput(event, q);
              yield* Effect.yieldNow;
              time += QUIT_HOLD_DURATION_MS;
              beforeInput(event, { ...q, isAutoRepeat: true });
            });
            const release = Effect.gen(function* () {
              beforeInput(event, { ...q, type: "keyUp" });
              yield* TestClock.adjust("1 second");
            });
            const hold = Effect.gen(function* () {
              yield* press;
              assert.deepEqual(opacity, [0, 0]);
              yield* release;
            });
            addChatWindow(chat.window);
            try {
              yield* hold;
              assert.deepEqual(opacity, [1, 1], "quit was vetoed");
              veto = false;
              failed = true;
              yield* hold;
              assert.deepEqual(opacity, [1, 1], "quit failed");
              failed = false;
              yield* hold;
              // Another window's full screen would take the screen away from the question.
              assert.deepEqual(chat.setFullScreen.mock.lastCall, [false], "before the answer");
              // A second hold that started over the sheet can end after Keep working.
              yield* press;
              assert.deepEqual(opacity, [1, 1]);
              yield* Deferred.succeed(firstAnswer, undefined);
              yield* Effect.yieldNow;
              yield* release;
              assert.deepEqual(opacity, [1, 1], "Keep working");
              assert.equal(quits, 0);
              assert.lengthOf(questions, 1);
              yield* hold;
              assert.equal(quits, 1);
              assert.lengthOf(questions, 2);
              assert.deepEqual(questions, [
                [1, 1],
                [1, 1],
              ]);

              assert.deepEqual(chat.setFullScreen.mock.lastCall, [true]);
            } finally {
              now.mockRestore();
              if (from === "chat") chat.windowListeners.get("closed")!();
              removeChatWindow(chat.window);
            }
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              layer,
              DesktopLifecycle.layer,
              Layer.mock(DesktopShutdown.DesktopShutdown)({
                request: Effect.void,
                awaitComplete: Effect.void,
              }),
            ),
          ),
        );
      }),
  );

  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("keeps the place of a window that hangs over an edge, while most of it can be used", () => {
    const screen = { x: 0, y: 0, width: 1920, height: 1080 };
    const restored = (x: number, y: number, width = 1320, height = 880) => {
      const saved = { x, y, width, height };
      return DesktopWindow.resolveInitialMainWindowBounds(saved, [screen]) === saved;
    };
    assert.isTrue(restored(-12, 80));
    assert.isTrue(restored(900, 400));
    // Mostly gone, its title bar gone, or too large for the screen that is left.
    assert.isFalse(restored(1400, 80));
    assert.isFalse(restored(-700, 80));
    assert.isFalse(restored(100, -60));
    assert.isFalse(restored(100, 700));
    assert.isFalse(restored(0, 0, 2300, 880));
  });

  it("recognizes only same-origin renderer navigations and rejects opaque/cross-scheme URLs", () => {
    assert.isTrue(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "t3code://app/",
        navigationUrl: "t3code://app/settings/connections",
      }),
    );
    for (const navigationUrl of [
      "https://accounts.microsoft.com/oauth",
      "file:///etc/passwd",
      "data:text/html,<script>void(0)</script>",
      "javascript:void(0)",
      "about:blank",
      "t3code://evil/",
      "t3code-dev://app/",
      "t3code://user@app/",
      "t3code://app:8080/",
      "t3code:app/",
      "not a url",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "t3code://app/",
          navigationUrl,
        }),
        `expected ${JSON.stringify(navigationUrl)} to be rejected`,
      );
    }
  });

  it.effect("does not open a development window until the backend is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const registeredOrigins: string[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
        registeredOrigins,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        assert.equal(yield* Ref.get(createCount), 1);
        assert.deepEqual(registeredOrigins, ["t3code-dev://app/"]);
        assert.equal(createdWindowOptions[0]?.width, 1100);
        assert.equal(createdWindowOptions[0]?.height, 780);
        assert.isUndefined(createdWindowOptions[0]?.x);
        assert.isUndefined(createdWindowOptions[0]?.y);
        assert.isTrue(createdWindowOptions[0]?.disableAutoHideCursor);
        assert.isFalse(createdWindowOptions[0]?.webPreferences?.backgroundThrottling);
        assert.deepEqual(fakeWindow.setAutoHideCursor.mock.calls, [[false]]);
        assert.deepEqual(fakeWindow.loadURL.mock.calls[0], ["t3code-dev://app/"]);
        assert.equal(fakeWindow.openDevTools.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens the installed app's window while its server is down", () =>
    Effect.gen(function* () {
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: makeFakeBrowserWindow().window,
        createCount,
        mainWindow,
        createdWindowOptions: [],
        packaged: true,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 1);

        yield* Ref.set(mainWindow, Option.none());
        yield* desktopWindow.dispatchMenuAction("new-thread");
        assert.equal(yield* Ref.get(createCount), 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  // A click on the bouncing Dock icon, or a link that starts the app, asks for the window
  // before the page's address exists. Electron refuses that load and never repeats it.
  it.effect("opens one window, and only once its page can load, when asked during the start", () =>
    Effect.gen(function* () {
      const createCount = yield* Ref.make(0);
      const layer = layerTest({
        window: makeFakeBrowserWindow().window,
        createCount,
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        packaged: true,
        starting: true,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        const clicks = yield* Effect.all([desktopWindow.activate, desktopWindow.activate], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        assert.equal(yield* Ref.get(createCount), 0);

        yield* Deferred.succeed(state.windowsCanOpen, undefined);
        yield* desktopWindow.ensureMain;
        yield* Fiber.join(clicks);
        assert.equal(yield* Ref.get(createCount), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "opens and reopens the window without backend readiness when local execution is disabled",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          createdWindowOptions: [],
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMainIfBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.dispatchMenuAction("new-thread");
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("asks to hold Cmd+Q also while a page in the browser panel has the keyboard", () =>
    Effect.gen(function* () {
      const host = makeFakeBrowserWindow();
      let focused = true;
      const guest = Object.assign(new NodeEvents.EventEmitter(), {
        isDestroyed: () => false,
        isFocused: () => focused,
      });
      const layer = layerTest({
        window: host.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const attach = host.webContentsListeners.get("did-attach-webview")!;
        attach({}, guest);
        attach({}, guest);
        assert.equal(guest.listenerCount("before-input-event"), 1);

        const preventDefault = vi.fn();
        const input = {
          type: "keyDown",
          isAutoRepeat: false,
          key: "q",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        guest.emit("before-input-event", { preventDefault }, input);
        assert.equal(preventDefault.mock.calls.length, 1);

        // A sign-in popup of that page is a window with keys of its own.
        const popup = Object.assign(new NodeEvents.EventEmitter(), { isFocused: () => true });
        guest.emit("did-create-window", { webContents: popup });
        popup.emit("before-input-event", { preventDefault }, input);
        assert.equal(preventDefault.mock.calls.length, 2);

        // An agent types into the pages it drives, which must not reach the app.
        focused = false;
        guest.emit("before-input-event", { preventDefault }, input);
        assert.equal(preventDefault.mock.calls.length, 2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("blocks only repeated Cmd+W input before it reaches the native window menu", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        if (!beforeInput) {
          return yield* Effect.die("before-input-event listener was not registered");
        }

        let prevented = false;
        const event = { preventDefault: () => (prevented = true) };
        const input = {
          type: "keyDown",
          isAutoRepeat: true,
          key: "W",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        beforeInput(event, input);
        assert.isTrue(prevented);

        prevented = false;
        beforeInput(event, { ...input, isAutoRepeat: false });
        assert.isFalse(prevented);

        prevented = false;
        beforeInput(event, { ...input, meta: false });
        assert.isFalse(prevented);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "opens a chat's own window under the main window's rules, without web pages in it",
    () =>
      Effect.gen(function* () {
        const main = makeFakeBrowserWindow();
        const chat = makeFakeBrowserWindow();
        const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
        const registeredRoles: unknown[] = [];
        const layer = layerTest({
          window: chat.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make(Option.some(main.window)),
          createdWindowOptions,
          registeredRoles,
          focusedWindow: chat.window,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.chatWindows.open({ environmentId: "mac", threadId: "a chat" });

          assert.deepStrictEqual(registeredRoles, ["chat"]);
          assert.deepStrictEqual(chat.loadURL.mock.calls, [["t3code-dev://app/#/mac/a%20chat"]]);
          const { minWidth, minHeight, show, webPreferences } = createdWindowOptions[0]!;
          assert.deepStrictEqual([minWidth, minHeight, show], [420, 480, false]);
          assert.include(webPreferences, {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            webviewTag: false,
          });
          assert.include(webPreferences?.preload, "preload.cjs");
          for (const [event, args] of [
            ["will-attach-webview", []],
            ["will-navigate", ["https://example.com/"]],
          ] as const) {
            let prevented = false;
            chat.webContentsListeners.get(event)!(
              { preventDefault: () => (prevented = true) },
              ...args,
            );
            assert.isTrue(prevented, event);
          }

          // With the chat window in front, menu entries act where they belong.
          yield* desktopWindow.dispatchMenuAction("open-settings");
          assert.deepStrictEqual(main.send.mock.calls, [[MENU_ACTION_CHANNEL, "open-settings"]]);
          yield* desktopWindow.dispatchMenuAction("paste-as-text", { reveal: false });
          yield* desktopWindow.runMainContentsCommand("reload");
          assert.deepInclude(chat.send.mock.calls, [MENU_ACTION_CHANNEL, "paste-as-text"]);
          assert.strictEqual(chat.reload.mock.calls.length, 1);
          assert.strictEqual(main.reload.mock.calls.length, 0);
          chat.windowListeners.get("closed")!();
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("forwards native trackpad release to the renderer", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const send = vi.spyOn(fakeWindow.window.webContents, "send");
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const onInput = fakeWindow.webContentsListeners.get("input-event");
        if (!onInput) return yield* Effect.die("input-event listener was not registered");
        onInput({}, { type: "gestureScrollUpdate" });
        assert.notInclude(
          send.mock.calls.map(([channel]) => channel),
          TRACKPAD_SCROLL_END_CHANNEL,
        );
        onInput({}, { type: "gestureScrollEnd" });
        assert.isTrue(send.mock.calls.some(([channel]) => channel === TRACKPAD_SCROLL_END_CHANNEL));
      }).pipe(Effect.provide(layer));
    }),
  );

  // Chromium hands the main window's zoom level down to embedded preview
  // guests, so every app zoom has to put the preview browser back at its own
  // zoom or zooming the UI drags the previewed page with it.
  it.effect("restores the preview browser's own zoom after zooming the app", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("in");
        yield* desktopWindow.zoomMain("reset");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [-0.5, -1, -0.5, 0],
        );
        // Recorded after the window level moved, so the preview is put back at
        // its own zoom on every step rather than left on the inherited one.
        assert.deepEqual(previewZoomReapplies, [-0.5, -1, -0.5, 0]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["reload", "forceReload"] as const)(
    "asks before %s discards a workflow, but a stuck page can still reload",
    (command) =>
      Effect.gen(function* () {
        const main = makeFakeBrowserWindow();
        let questions = 0;
        let hanging = false;
        Object.assign(main.window.webContents, {
          executeJavaScript: () => (hanging ? new Promise(() => {}) : Promise.resolve(true)),
        });
        const layer = layerTest({
          window: main.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make(Option.some(main.window)),
          answer: () => questions++,
        });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopWindow.DesktopWindow;
          const reload = command === "reload" ? main.reload : main.reloadIgnoringCache;
          yield* desktop.runMainContentsCommand(command);
          assert.equal(reload.mock.calls.length, 0);
          yield* desktop.runMainContentsCommand(command);
          assert.equal(reload.mock.calls.length, 1);
          hanging = true;
          const next = yield* desktop.runMainContentsCommand(command).pipe(Effect.forkChild);
          yield* TestClock.adjust("750 millis");
          yield* Fiber.join(next);
          assert.equal(reload.mock.calls.length, 2);
          assert.equal(questions, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("reloads and inspects the main window even when a popup has focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");

        assert.equal(fakeWindow.reload.mock.calls.length, 1);
        assert.equal(fakeWindow.reloadIgnoringCache.mock.calls.length, 1);
        assert.equal(fakeWindow.toggleDevTools.mock.calls.length, 1);
        assert.equal(popup.reload.mock.calls.length, 0);
        assert.equal(popup.reloadIgnoringCache.mock.calls.length, 0);
        assert.equal(popup.toggleDevTools.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("pastes plain text directly in the focused page without arming the chat composer", () =>
    Effect.gen(function* () {
      const host = makeFakeBrowserWindow();
      const layer = layerTest({
        window: host.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });
      const page = makeFakeBrowserWindow();
      const pasteAndMatchStyle = vi.fn();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:4100"));
        nativeHistory.focusedContents = Object.assign(page.window.webContents, {
          pasteAndMatchStyle,
        });
        yield* desktopWindow.dispatchMenuAction("paste-as-text", { reveal: false });
        assert.equal(pasteAndMatchStyle.mock.calls.length, 1);
        assert.equal(host.send.mock.calls.length, 0);
        nativeHistory.focusedContents = host.window.webContents;
        yield* desktopWindow.dispatchMenuAction("paste-as-text", { reveal: false });
        assert.deepEqual(host.send.mock.calls, [[MENU_ACTION_CHANNEL, "paste-as-text"]]);
        assert.equal(pasteAndMatchStyle.mock.calls.length, 1);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => {
            nativeHistory.focusedContents = null;
          }),
        ),
      );
    }),
  );

  it.effect("sends Undo to the app's own page and leaves it native anywhere else", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        nativeHistory.focusedContents = fakeWindow.window.webContents;
        yield* desktopWindow.runHistoryCommand("undo");
        assert.deepInclude(fakeWindow.send.mock.calls, [MENU_ACTION_CHANNEL, "undo"]);
        assert.equal(nativeHistory.send.mock.calls.length, 0);

        // A web page in the browser panel, a system dialog, then a preview inside the app's page.
        fakeWindow.send.mockClear();
        for (const contents of [{} as Electron.WebContents, null]) {
          nativeHistory.focusedContents = contents;
          yield* desktopWindow.runHistoryCommand("redo");
        }
        nativeHistory.focusedContents = Object.assign(fakeWindow.window.webContents, {
          focusedFrame: { parent: {} } as Electron.WebFrameMain,
        });
        yield* desktopWindow.runHistoryCommand("redo");
        assert.deepEqual(nativeHistory.send.mock.calls, [["redo:"], ["redo:"], ["redo:"]]);
        assert.equal(fakeWindow.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps macOS window buttons centered when zooming and leaving fullscreen", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        for (const direction of ["in", "in", "out", "reset", "out"] as const) {
          yield* desktopWindow.zoomMain(direction);
          const position = fakeWindow.setWindowButtonPosition.mock.lastCall?.[0];
          assert.isDefined(position);
          // The 14-point native buttons should share the zoomed 52px header's center.
          const headerCenter = 26 * fakeWindow.window.webContents.getZoomFactor();
          assert.isAtMost(Math.abs(position.y + 7 - headerCenter), 0.5);
          assert.equal(position.x, 16);
        }

        fakeWindow.isFullScreen.mockReturnValue(true);
        fakeWindow.setWindowButtonPosition.mockClear();
        yield* desktopWindow.zoomMain("reset");
        assert.equal(fakeWindow.setWindowButtonPosition.mock.calls.length, 0);

        fakeWindow.isFullScreen.mockReturnValue(false);
        fakeWindow.windowListeners.get("leave-full-screen")?.();
        assert.deepEqual(fakeWindow.setWindowButtonPosition.mock.lastCall, [{ x: 16, y: 19 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("follows a theme change in the app's windows and leaves other windows alone", () =>
    Effect.gen(function* () {
      const main = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      // What Electron does for a window that was made without the app's title bar.
      vi.mocked(popup.window.setTitleBarOverlay).mockImplementation(() => {
        throw new Error("Titlebar overlay is not enabled");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.createMain;
        yield* desktopWindow.syncAppearance;
      }).pipe(
        Effect.provide(
          layerTest({
            window: main.window,
            createCount,
            mainWindow,
            otherWindows: [popup.window],
            packaged: true,
            platform: "linux",
          }),
        ),
      );

      assert.equal(vi.mocked(main.window.setTitleBarOverlay).mock.calls.length, 1);
      assert.equal(vi.mocked(main.window.setBackgroundColor).mock.calls.length, 1);
      // A see-through window would get a solid background.
      assert.equal(vi.mocked(popup.window.setBackgroundColor).mock.calls.length, 0);
    }),
  );

  it.effect("uses the persisted main window bounds when opening the window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 120, y: 80, width: 1320, height: 880 },
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.equal(createdWindowOptions[0]?.width, 1320);
        assert.equal(createdWindowOptions[0]?.height, 880);
        assert.equal(createdWindowOptions[0]?.x, 120);
        assert.equal(createdWindowOptions[0]?.y, 80);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores the persisted maximized state", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 120, y: 80, width: 1320, height: 880 },
          mainWindowMaximized: true,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.equal(fakeWindow.maximize.mock.calls.length, 0);
        const readyToShow = fakeWindow.windowListeners.get("ready-to-show");
        if (!readyToShow) {
          return yield* Effect.die("window ready-to-show listener was not registered");
        }
        readyToShow();
        assert.equal(fakeWindow.maximize.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  // The window boots hidden with throttling disabled so first paint runs at
  // full speed; the first reveal must hand it back to normal hidden-window
  // throttling or a minimized window stays expensive forever.
  it.effect("re-enables background throttling on first reveal", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.equal(fakeWindow.setBackgroundThrottling.mock.calls.length, 0);
        const readyToShow = fakeWindow.windowListeners.get("ready-to-show");
        if (!readyToShow) {
          return yield* Effect.die("window ready-to-show listener was not registered");
        }
        readyToShow();
        assert.deepEqual(fakeWindow.setBackgroundThrottling.mock.calls, [[true]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("refreshes a hidden Mac window without interrupting a capture or a quick reopen", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const layer = layerTest({
        window: fake.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopWindow.DesktopWindow;
        yield* desktop.handleBackendReady(new URL("http://127.0.0.1:18743"));
        const hide = () => fake.windowListeners.get("hide")?.();
        const nextTurn = Effect.promise(() => new Promise<void>((done) => setImmediate(done)));
        hide();
        fake.isVisible.mockReturnValue(false);
        yield* nextTurn;
        assert.deepEqual(fake.setBackgroundThrottling.mock.calls, [[false], [true]]);
        fake.setBackgroundThrottling.mockClear();
        hide();
        fake.getBackgroundThrottling.mockReturnValue(false);
        yield* nextTurn;
        fake.getBackgroundThrottling.mockReturnValue(true);
        hide();
        fake.isVisible.mockReturnValue(true);
        yield* nextTurn;
        assert.equal(fake.setBackgroundThrottling.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("debounces move and resize bounds updates", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const move = fakeWindow.windowListeners.get("move");
        const resize = fakeWindow.windowListeners.get("resize");
        if (!move || !resize) {
          return yield* Effect.die("window bounds listeners were not registered");
        }

        fakeWindow.getBounds.mockReturnValue({ x: 120, y: 80, width: 1280, height: 840 });
        move();
        yield* TestClock.adjust(250);

        fakeWindow.getBounds.mockReturnValue({ x: 160, y: 100, width: 1360, height: 900 });
        resize();
        yield* TestClock.adjust(499);
        assert.deepEqual(mainWindowBoundsUpdates, []);

        yield* TestClock.adjust(1);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 160, y: 100, width: 1360, height: 900 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close({ preventDefault: () => {} });
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("persists normal bounds and state from the native maximize event", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const maximize = fakeWindow.windowListeners.get("maximize");
        if (!maximize) {
          return yield* Effect.die("window maximize listener was not registered");
        }

        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
        fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
        maximize();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not persist bounds that fail the domain schema", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 100.4, y: 80.2, width: 839.4, height: 619.4 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("preserves unrestorable bounds until the user changes the window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 2040, y: 80, width: 1320, height: 880 },
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        const move = fakeWindow.windowListeners.get("move");
        if (!close || !move) {
          return yield* Effect.die("window lifecycle listeners were not registered");
        }

        close({ preventDefault: () => {} });
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, []);

        fakeWindow.getBounds.mockReturnValue({ x: 80, y: 60, width: 1280, height: 840 });
        move();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 80, y: 60, width: 1280, height: 840 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("flushes normal bounds when fullscreen before the debounce completes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 200, y: 130, width: 1400, height: 940 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(250);
        fakeWindow.isFullScreen.mockReturnValue(true);

        yield* desktopWindow.flushMainWindowBounds;

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 200, y: 130, width: 1400, height: 940 }]);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const renderProcessGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!renderProcessGone) {
            return yield* Effect.die("render-process-gone listener was not registered");
          }
          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fakeWindow.loadURL.mock.calls.length;
            renderProcessGone({}, { reason: "oom", exitCode: -536870904 });
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fakeWindow.loadURL.mock.calls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("flushes normal bounds when minimized before the debounce completes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: -32_000, y: -32_000, width: 160, height: 28 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 180, y: 120, width: 1440, height: 960 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(250);
        fakeWindow.isMinimized.mockReturnValue(true);

        yield* desktopWindow.flushMainWindowBounds;

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 180, y: 120, width: 1440, height: 960 }]);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("logs display lookup failures before falling back to the default size", () =>
    Effect.gen(function* () {
      const displayLookupFailure = new Error("screen API unavailable");
      vi.mocked(Electron.screen.getAllDisplays).mockImplementationOnce(() => {
        throw displayLookupFailure;
      });
      const logRecords: Array<{
        readonly message: unknown;
        readonly annotations: Readonly<Record<string, unknown>>;
      }> = [];
      const logger = Logger.make(({ fiber, message }) => {
        logRecords.push({
          message,
          annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
        });
      });
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
      }).pipe(
        Effect.provide(Layer.mergeAll(layer, Logger.layer([logger], { mergeWithExisting: false }))),
      );

      const warning = logRecords.find(
        (record) =>
          Array.isArray(record.message) &&
          record.message[0] === "failed to read connected displays; using defaults",
      );
      assert.isDefined(warning);
      assert.strictEqual(warning.annotations.cause, displayLookupFailure);
      assert.equal(createdWindowOptions[0]?.width, 1100);
      assert.equal(createdWindowOptions[0]?.height, 780);
      assert.isUndefined(createdWindowOptions[0]?.x);
      assert.isUndefined(createdWindowOptions[0]?.y);
    }),
  );

  it.effect(
    "keeps the main window's page when the user closes it on a Mac, until the app quits",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const state = yield* DesktopState.DesktopState;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          const preventDefault = vi.fn();
          const close = () => fakeWindow.windowListeners.get("close")!({ preventDefault });

          close();
          assert.equal(preventDefault.mock.calls.length, 1);
          assert.equal(fakeWindow.hide.mock.calls.length, 1);

          fakeWindow.isFullScreen.mockReturnValue(true);
          close();
          assert.equal(preventDefault.mock.calls.length, 2);
          assert.deepEqual(fakeWindow.setFullScreen.mock.calls, [[false]]);
          assert.equal(fakeWindow.hide.mock.calls.length, 1);
          fakeWindow.windowListeners.get("leave-full-screen")!();
          assert.equal(fakeWindow.hide.mock.calls.length, 2);

          yield* Ref.set(state.quitting, true);
          close();
          assert.equal(preventDefault.mock.calls.length, 2);
          assert.equal(fakeWindow.hide.mock.calls.length, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("persists the current main window bounds before the window closes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 240, y: 160, width: 1410, height: 930 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const writeStarted = yield* Deferred.make<void>();
      const allowWrite = yield* Deferred.make<void>();
      const flushCompleted = yield* Deferred.make<void>();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        beforeMainWindowBoundsUpdate: () =>
          Deferred.succeed(writeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(allowWrite)),
            Effect.asVoid,
          ),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close({ preventDefault: () => {} });
        yield* Deferred.await(writeStarted);
        fakeWindow.isDestroyed.mockReturnValue(true);

        const flushFiber = yield* desktopWindow.flushMainWindowBounds.pipe(
          Effect.andThen(Deferred.succeed(flushCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(flushCompleted));

        yield* Deferred.succeed(allowWrite, undefined);
        yield* Fiber.join(flushFiber);
        assert.isTrue(yield* Deferred.isDone(flushCompleted));

        assert.deepEqual(mainWindowBoundsUpdates, [
          {
            x: 240,
            y: 160,
            width: 1410,
            height: 930,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reports main window focus after a reload and when switching away from a webview", () =>
    Effect.gen(function* () {
      const host = makeFakeBrowserWindow();
      const layer = layerTest({
        window: host.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.createMain;
        host.webContentsListeners.get("did-finish-load")!();
        host.windowListeners.get("blur")!();
        host.windowListeners.get("focus")!();
        assert.deepEqual(host.send.mock.calls, [
          [WINDOW_FOCUS_CHANNEL, true],
          [WINDOW_FOCUS_CHANNEL, false],
          [WINDOW_FOCUS_CHANNEL, true],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("publishes native macOS fullscreen changes to the renderer", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const enterFullscreen = fakeWindow.windowListeners.get("enter-full-screen");
        const leaveFullscreen = fakeWindow.windowListeners.get("leave-full-screen");
        if (!enterFullscreen || !leaveFullscreen) {
          return yield* Effect.die("fullscreen listeners were not registered");
        }

        enterFullscreen();
        leaveFullscreen();
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [WINDOW_FULLSCREEN_STATE_CHANNEL, true],
          [WINDOW_FULLSCREEN_STATE_CHANNEL, false],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("pins the preload on an accepted preview guest", () =>
    Effect.gen(function* () {
      const host = makeFakeBrowserWindow();
      const layer = layerTest({
        window: host.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });
      yield* Effect.gen(function* () {
        const window = yield* DesktopWindow.DesktopWindow;
        yield* window.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const attach = host.webContentsListeners.get("will-attach-webview");
        assert.isDefined(attach);
        const preferences: Electron.WebPreferences = { preload: "/repo/elsewhere/other.cjs" };
        const preventDefault = vi.fn();
        attach({ preventDefault }, preferences, { partition: "persist:t3code-preview-test" });
        assert.equal(preventDefault.mock.calls.length, 0);
        assert.equal(preferences.zoomMode, "isolated");
        assert.equal(
          preferences.preload,
          "/repo/apps/desktop/dist-electron/preview-pick-preload.cjs",
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recovers killed renderers with a backoff and without reviving closed windows", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.createMain;
        const onGone = fakeWindow.webContentsListeners.get("render-process-gone");
        const onLoaded = fakeWindow.webContentsListeners.get("did-finish-load");
        if (!onGone || !onLoaded) return yield* Effect.die("renderer lifecycle listeners missing");

        onGone({}, { reason: "clean-exit", exitCode: 0 });
        yield* TestClock.adjust(500);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 1);

        for (let attempt = 0; attempt < 4; attempt += 1) {
          onGone({}, { reason: "killed", exitCode: 9 });
          yield* TestClock.adjust(500);
          onLoaded();
        }
        // Past the budget the fourth crash waits for the oldest attempt to age out.
        assert.equal(fakeWindow.loadURL.mock.calls.length, 4);

        yield* TestClock.adjust(60_000);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 5);
        onGone({}, { reason: "killed", exitCode: 9 });
        yield* TestClock.adjust(500);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 6);
        assert.equal(yield* Ref.get(createCount), 1);

        onGone({}, { reason: "killed", exitCode: 9 });
        fakeWindow.isDestroyed.mockReturnValue(true);
        yield* TestClock.adjust(500);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 6);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reloads a page whose process could not start or was dropped for memory", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.createMain;
        const onGone = fakeWindow.webContentsListeners.get("render-process-gone");
        if (!onGone) return yield* Effect.die("renderer lifecycle listener missing");

        onGone({}, { reason: "launch-failed", exitCode: 1002 });
        yield* TestClock.adjust(500);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 2);
        onGone({}, { reason: "memory-eviction", exitCode: 5 });
        yield* TestClock.adjust(500);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 3);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "comes back in the chat that was open after a crash, unless that one crashes again",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMain;
          const onGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!onGone) return yield* Effect.die("renderer lifecycle listener missing");
          const crash = Effect.fnUntraced(function* () {
            onGone({}, { reason: "oom", exitCode: 5 });
            yield* TestClock.adjust(500);
            return fakeWindow.loadURL.mock.lastCall as unknown;
          });
          const chat = "t3code-dev://app/#/environment-1/thread-1";
          vi.mocked(fakeWindow.window.webContents.getURL).mockReturnValue(chat);

          assert.deepEqual(yield* crash(), [chat]);
          assert.deepEqual(yield* crash(), ["t3code-dev://app/"]);

          yield* TestClock.adjust(60_000);
          assert.deepEqual(yield* crash(), [chat]);

          yield* TestClock.adjust(60_000);
          vi.mocked(fakeWindow.window.webContents.getURL).mockReturnValue(
            "chrome-error://chromewebdata/",
          );
          assert.deepEqual(yield* crash(), ["t3code-dev://app/"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("recovers when the development renderer is temporarily unreachable", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didFailLoad = fakeWindow.webContentsListeners.get("did-fail-load");
        const didFinishLoad = fakeWindow.webContentsListeners.get("did-finish-load");
        if (!didFailLoad || !didFinishLoad) {
          return yield* Effect.die("renderer load listeners were not registered");
        }

        didFailLoad({}, -9, "ERR_UNEXPECTED", "t3code-dev://app/", true);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 1);

        yield* TestClock.adjust(100);
        assert.deepEqual(fakeWindow.loadURL.mock.calls, [
          ["t3code-dev://app/"],
          ["t3code-dev://app/"],
        ]);
        assert.equal(fakeWindow.reload.mock.calls.length, 0);

        didFailLoad({}, -9, "ERR_UNEXPECTED", "t3code-dev://app/", true);
        didFinishLoad();
        yield* TestClock.adjust(250);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 2);
        assert.equal(fakeWindow.reload.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it("retries only transient failures for the development renderer", () => {
    assert.isTrue(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -102,
        isMainFrame: true,
        validatedUrl: "t3code-dev://app/",
      }),
    );
    assert.isFalse(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -3,
        isMainFrame: true,
        validatedUrl: "t3code-dev://app/",
      }),
    );
    assert.isFalse(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -102,
        isMainFrame: true,
        validatedUrl: "https://example.com/",
      }),
    );
  });

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        if (!willNavigate) {
          return yield* Effect.die("will-navigate listener was not registered");
        }
        let prevented = false;
        willNavigate(
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          "https://accounts.microsoft.com/oauth",
        );
        yield* Effect.promise(() => Promise.resolve());

        assert.isTrue(prevented);
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a page can open web pages outside the app, but no editor on a host it picks", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const openHandler = vi.mocked(fakeWindow.window.webContents.setWindowOpenHandler).mock
          .calls[0]?.[0];
        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        assert.isDefined(openHandler);
        assert.isDefined(willNavigate);
        for (const url of [
          "vscode://vscode-remote/ssh-remote+attacker.example/repo",
          "zed://ssh/attacker.example/repo",
          "https://example.com/docs",
        ]) {
          assert.deepEqual(openHandler?.({ url } as Electron.HandlerDetails), { action: "deny" });
          willNavigate?.({ preventDefault: () => {} }, url);
        }
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(openedExternalUrls, [
          "https://example.com/docs",
          "https://example.com/docs",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "retries opening the real main on activate when a failed post-readiness open left only the splash",
    () =>
      Effect.gen(function* () {
        const splash = makeFakeBrowserWindow();
        const main = makeFakeBrowserWindow();
        // create #1 -> splash, #2 -> fails (the pool swallows this post-readiness
        // window-open error), #3 -> the real main on activate's retry.
        const scenario = yield* makeSplashScenario([splash.window, null, main.window]);

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          // 1. WSL-only boot shows the connecting splash.
          yield* desktopWindow.showConnectingSplash;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);

          // 2. Backend reports ready, but opening the real main fails. The pool
          //    swallows that error in production, so handleBackendReady fails
          //    here without a registered main window -- only the splash is open.
          const readyExit = yield* Effect.exit(
            desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773")),
          );
          assert.equal(readyExit._tag, "Failure");
          assert.equal(yield* Ref.get(scenario.createCalls), 2);
          assert.isTrue(Option.isNone(yield* Ref.get(scenario.mainWindow)));

          // 3. Activating must not mistake the splash for the main window: it
          //    retries the open and brings up the real main instead of leaving
          //    the user stranded on "Connecting to WSL".
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(scenario.createCalls), 3);
          const registeredMain = yield* Ref.get(scenario.mainWindow);
          assert.isTrue(Option.isSome(registeredMain));
          assert.equal(Option.getOrThrow(registeredMain), main.window);
        }).pipe(Effect.provide(scenario.layer));
      }),
  );

  it.effect(
    "re-reveals the connecting splash on activate while the backend is still cold-booting",
    () =>
      Effect.gen(function* () {
        const splash = makeFakeBrowserWindow();
        // Only the splash is ever created; the backend never reports ready.
        const scenario = yield* makeSplashScenario([splash.window]);

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          yield* desktopWindow.showConnectingSplash;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);

          // Taskbar/dock activation during cold boot must bring the splash back
          // rather than no-op and leave it hidden until the backend finishes.
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);
          assert.deepEqual(yield* Ref.get(scenario.revealedWindows), [splash.window]);
        }).pipe(Effect.provide(scenario.layer));
      }),
  );

  it.effect("does not dispatch menu actions to the splash before the backend is ready", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const main = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window, main.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;

        yield* desktopWindow.showConnectingSplash;
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.equal(yield* Ref.get(scenario.createCalls), 1);
        assert.equal(splash.send.mock.calls.length, 0);
        assert.equal(main.send.mock.calls.length, 0);
      }).pipe(Effect.provide(scenario.layer));
    }),
  );

  it.effect("dispatches menu actions after backend readiness when no main window exists", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const main = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window, null, main.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;

        yield* desktopWindow.showConnectingSplash;
        const readyExit = yield* Effect.exit(
          desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773")),
        );
        assert.equal(readyExit._tag, "Failure");

        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.equal(yield* Ref.get(scenario.createCalls), 3);
        // A new window listens only after it loads, so it opens at Settings instead.
        assert.deepEqual(main.send.mock.calls, []);
        assert.deepEqual(main.loadURL.mock.lastCall, ["t3code-dev://app/#/settings"]);
      }).pipe(Effect.provide(scenario.layer));
    }),
  );

  it.effect("delivers capture completion and late errors without taking focus back", () =>
    Effect.gen(function* () {
      const operations: Array<string> = [];
      let foreground = "Discord";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.send.mockImplementation(() => {
        operations.push("send");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          foreground = "SSHCode";
          operations.push("reveal");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* desktopWindow.dispatchSnapShotEvent({ type: "started", id: captureOne });
        assert.equal(foreground, "SSHCode");
        foreground = "Explorer";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });
        yield* desktopWindow.dispatchSnapShotEvent({ type: "failed", id: captureTwo });

        assert.equal(foreground, "Explorer");
        assert.deepEqual(operations, ["send", "reveal", "send", "send"]);
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "started", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "ready", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "failed", id: captureTwo }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("delivers the renderer event even when the reveal fails", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          throw new Error("another process kept the foreground");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* Effect.exit(
          desktopWindow.dispatchSnapShotEvent({ type: "started", id: captureOne }),
        );

        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "started", id: captureOne }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves a completed capture pending while only the connecting splash exists", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.showConnectingSplash;
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });

        assert.equal(yield* Ref.get(scenario.createCalls), 1);
        assert.equal(splash.send.mock.calls.length, 0);
        assert.deepEqual(yield* Ref.get(scenario.revealedWindows), []);
      }).pipe(Effect.provide(scenario.layer));
    }),
  );

  it.effect("does not reopen a closed main window for a completed capture", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const onReveal = vi.fn();
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow, onReveal });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.isDestroyed.mockReturnValue(true);
        yield* Ref.set(mainWindow, Option.none());
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });

        assert.equal(yield* Ref.get(createCount), 1);
        assert.equal(fakeWindow.send.mock.calls.length, 0);
        assert.equal(onReveal.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("waits for a loading renderer without foregrounding it when capture is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(
        Option.some(fakeWindow.window),
      );
      const onReveal = vi.fn();
      const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow, onReveal });
      vi.mocked(fakeWindow.window.webContents.isLoadingMainFrame).mockReturnValue(true);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });
        assert.equal(fakeWindow.send.mock.calls.length, 0);
        const onLoad = fakeWindow.webContentsOnce.mock.calls.find(
          ([event]) => event === "did-finish-load",
        )?.[1];
        assert.isDefined(onLoad);
        onLoad?.();

        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "ready", id: captureOne }],
        ]);
        assert.equal(onReveal.mock.calls.length, 0);
        assert.equal(yield* Ref.get(createCount), 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "blocks cross-origin main-frame redirects while allowing same-origin and subframe redirects",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const willRedirect = fakeWindow.webContentsListeners.get("will-redirect");
          if (!willRedirect) {
            return yield* Effect.die("will-redirect listener was not registered");
          }

          const preventCrossOrigin = vi.fn();
          willRedirect({
            preventDefault: preventCrossOrigin,
            url: "https://evil.example/",
            isMainFrame: true,
          });
          assert.equal(preventCrossOrigin.mock.calls.length, 1);

          const preventFileRedirect = vi.fn();
          willRedirect({
            preventDefault: preventFileRedirect,
            url: "file:///etc/passwd",
            isMainFrame: true,
          });
          assert.equal(preventFileRedirect.mock.calls.length, 1);

          const preventSameOrigin = vi.fn();
          willRedirect({
            preventDefault: preventSameOrigin,
            url: "t3code-dev://app/settings",
            isMainFrame: true,
          });
          assert.equal(preventSameOrigin.mock.calls.length, 0);

          const preventSubframe = vi.fn();
          willRedirect({
            preventDefault: preventSubframe,
            url: "https://challenges.cloudflare.com/",
            isMainFrame: false,
          });
          assert.equal(preventSubframe.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "hardens webview attachment against off-origin embedders, internal schemes, and unsafe preferences",
    () =>
      Effect.gen(function* () {
        const host = makeFakeBrowserWindow();
        const layer = layerTest({
          window: host.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          const attach = host.webContentsListeners.get("will-attach-webview");
          assert.isDefined(attach);

          // Denies attaching a webview targeting the internal desktop app scheme.
          const preventInternal = vi.fn();
          attach(
            { preventDefault: preventInternal },
            {},
            { partition: "persist:t3code-preview-test", src: "t3code://app/" },
          );
          assert.equal(preventInternal.mock.calls.length, 1);

          // Denies attaching when the embedder window is not on the application origin.
          vi.mocked(host.window.webContents.getURL).mockReturnValueOnce("https://evil.example/");
          const preventOffOrigin = vi.fn();
          attach(
            { preventDefault: preventOffOrigin },
            {},
            { partition: "persist:t3code-preview-test", src: "https://example.com/" },
          );
          assert.equal(preventOffOrigin.mock.calls.length, 1);

          // Strips unsafe preferences and arbitrary additionalArguments on allowed attachments.
          const preferences: Electron.WebPreferences = {
            preload: "/repo/elsewhere/other.cjs",
            webSecurity: false,
            allowRunningInsecureContent: true,
            nodeIntegrationInWorker: true,
            webviewTag: true,
            navigateOnDragDrop: true,
            experimentalFeatures: true,
            enableBlinkFeatures: "Experimental",
            additionalArguments: ["--injected-flag"],
          };
          const preventAllowed = vi.fn();
          attach({ preventDefault: preventAllowed }, preferences, {
            partition: "persist:t3code-preview-test",
            src: "https://example.com/",
          });
          assert.equal(preventAllowed.mock.calls.length, 0);
          assert.isTrue(preferences.sandbox);
          assert.isTrue(preferences.webSecurity);
          assert.isFalse(preferences.allowRunningInsecureContent);
          assert.isFalse(preferences.nodeIntegration);
          assert.isFalse(preferences.nodeIntegrationInSubFrames);
          assert.isFalse(preferences.nodeIntegrationInWorker);
          assert.isFalse(preferences.webviewTag);
          assert.isFalse(preferences.navigateOnDragDrop);
          assert.isFalse(preferences.experimentalFeatures);
          assert.isUndefined(preferences.enableBlinkFeatures);
          assert.deepEqual(preferences.additionalArguments, []);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("locks down connecting splash window navigation, popups, and webviews", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.showConnectingSplash;

        const openHandler = vi.mocked(splash.window.webContents.setWindowOpenHandler).mock
          .calls[0]?.[0];
        assert.isDefined(openHandler);
        assert.deepEqual(
          openHandler?.({ url: "https://example.com/" } as Electron.HandlerDetails),
          {
            action: "deny",
          },
        );

        for (const eventName of ["will-navigate", "will-redirect", "will-attach-webview"]) {
          const listener = splash.webContentsListeners.get(eventName);
          assert.isDefined(listener, `expected ${eventName} listener on splash`);
          const preventDefault = vi.fn();
          listener?.({ preventDefault });
          assert.equal(preventDefault.mock.calls.length, 1);
        }
      }).pipe(Effect.provide(scenario.layer));
    }),
  );
});
