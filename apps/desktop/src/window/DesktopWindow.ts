import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as Electron from "electron";

import { type DesktopSnapShotEvent, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { fixedShortcutKey } from "@t3tools/shared/keybindings";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { isDesktopApplicationSchemeUrl, isTrustedDesktopOriginUrl } from "../ipc/trustedOrigin.ts";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { confirmWorkflowLoss, flushRendererStorage } from "../app/rendererStorage.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  addChatWindow,
  isChatWindow,
  openChatWindows,
  removeChatWindow,
} from "../electron/chatWindows.ts";
import {
  CHAT_WINDOW_ARGUMENT,
  MENU_ACTION_CHANNEL,
  QUIT_SHORTCUT_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WINDOW_FOCUS_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import { isInjectedGuestKey } from "../preview/GuestInput.ts";
import { PASSKEY_BRIDGE_ARGUMENT } from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import {
  chatFromWindowUrl,
  chatWindowUrl,
  MIN_CHAT_WINDOW_SIZE,
  windowUsableOnDisplay,
} from "./chatWindowPlacement.ts";
import { keepAgentPagesInPlace } from "./agentPageFrames.ts";
import { copyContextMenuImage } from "./ContextMenuImage.ts";
import { type DesktopChatWindows, makeDesktopChatWindows } from "./DesktopChatWindows.ts";
import { makeQuitShortcutHandler } from "./QuitHold.ts";

const TITLEBAR_HEIGHT = 40;
// Matches --workspace-topbar-height in apps/web/src/index.css. Native macOS
// buttons are 14 points tall and do not scale with the renderer's zoom.
const MACOS_WORKSPACE_TOPBAR_HEIGHT = 52;
const MACOS_WINDOW_BUTTON_RADIUS = 7;

function syncMacosWindowButtons(window: Electron.BrowserWindow): void {
  if (window.isDestroyed() || window.isFullScreen()) return;
  window.setWindowButtonPosition({
    x: 16,
    y: Math.round(
      (MACOS_WORKSPACE_TOPBAR_HEIGHT * window.webContents.getZoomFactor()) / 2 -
        MACOS_WINDOW_BUTTON_RADIUS,
    ),
  });
}

const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";
const MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS = 500;
const DEVELOPMENT_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
// Renderer crash (usually V8 OOM on long sessions) recovery: reload after a
// short delay, at most MAX_ATTEMPTS times per rolling WINDOW so a renderer
// that dies on boot cannot reload-loop forever.
const RENDERER_RECOVERY_RELOAD_DELAY_MS = 500;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([
  -2, // ERR_FAILED
  -7, // ERR_TIMED_OUT
  -9, // ERR_UNEXPECTED (custom protocol handler rejected)
  -102, // ERR_CONNECTION_REFUSED
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -118, // ERR_CONNECTION_TIMED_OUT
]);

type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

interface ApplicationWindowInput {
  readonly role: DesktopIpc.DesktopIpcWindowRole;
  readonly options: Electron.BrowserWindowConstructorOptions;
  readonly webPreferences: Electron.WebPreferences;
  /** The page to load, asked again whenever it has to be loaded anew, with its crashes of late. */
  readonly url: (window: Electron.BrowserWindow, recentCrashes: number) => string;
  readonly onFirstReveal: (window: Electron.BrowserWindow) => Effect.Effect<void>;
}

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopAssets.DesktopAssets
  | DesktopAppSettings.DesktopAppSettings
  | DesktopClientSettings.DesktopClientSettings
  | ElectronApp.ElectronApp
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopRendererHistory.DesktopRendererHistory
  | PreviewManager.PreviewManager;

export type DesktopWindowError =
  | ElectronWindow.ElectronWindowCreateError
  | PreviewManager.PreviewManagerError;

export type MainWindowZoomDirection = "in" | "out" | "reset";
export type MainWindowContentsCommand = "reload" | "forceReload" | "toggleDevTools";
export type HistoryCommand = "undo" | "redo";

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    readonly createMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly ensureMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly activate: Effect.Effect<void, DesktopWindowError>;
    readonly createMainIfBackendReady: Effect.Effect<void, DesktopWindowError>;
    // Show a lightweight "Connecting to WSL" splash window immediately (wsl-only
    // mode), before the WSL backend that acts as the primary is ready. It is
    // dismissed automatically once the real main window reveals.
    readonly showConnectingSplash: Effect.Effect<void>;
    // Marks the primary backend as ready so `createMainIfBackendReady` and the
    // macOS "activate without windows" path may open the real main window. The
    // renderer now always loads the local client URL (getDesktopUrl) and connects
    // to the backend through the connection layer, so the reported httpBaseUrl is
    // no longer used to point the window at the backend — it is kept only for the
    // readiness log and to preserve the callback contract the backend pool drives.
    readonly handleBackendReady: (httpBaseUrl: URL) => Effect.Effect<void, DesktopWindowError>;
    // Called when the backend transitions back to "not ready" (clean stop,
    // restart, crash). Clears the latch that lets `activate` auto-create a
    // window so a "macOS dock click" while the backend is down doesn't
    // produce a stranded window pointing at nothing.
    readonly handleBackendNotReady: Effect.Effect<void>;
    /** Chats in windows of their own, beside the main window. */
    readonly chatWindows: DesktopChatWindows<DesktopWindowError>;
    /** Saves where every window is, and which chats have one, before they go away. */
    readonly flushMainWindowBounds: Effect.Effect<void>;
    readonly prepareCaptureReveal: Effect.Effect<void>;
    readonly dispatchMenuAction: (
      action: string,
      options?: { readonly reveal?: boolean },
    ) => Effect.Effect<void, DesktopWindowError>;
    /**
     * Push a capture lifecycle event to the renderer. Only `started` reveals the
     * window; the rest must not interrupt the app the user has switched to.
     */
    readonly dispatchSnapShotEvent: (
      event: DesktopSnapShotEvent,
    ) => Effect.Effect<void, DesktopWindowError>;
    // Zooms the main window's own webContents. The Electron `zoomIn`/`zoomOut`
    // menu roles act on whichever webContents has keyboard focus, so with an
    // embedded preview WebContentsView (or DevTools) focused they zoom the
    // guest page instead of the app UI. The menu routes here to always target
    // the main window.
    readonly zoomMain: (direction: MainWindowZoomDirection) => Effect.Effect<void>;
    // Reload and DevTools for the main window's own webContents, for the same
    // reason as zoomMain: the Electron roles act on the focused webContents,
    // which is a preview guest whenever a browser page has focus. A focused
    // chat window is the app's own page, so there they act on that window.
    readonly runMainContentsCommand: (command: MainWindowContentsCommand) => Effect.Effect<void>;
    /**
     * Undo or Redo picked with the mouse. The native command only knows what Chromium itself
     * typed, so it finds nothing to redo in an editor with a history of its own: the app's page
     * does it there. Embedded pages, the browser panel and system dialogs keep the native command.
     */
    readonly runHistoryCommand: (command: HistoryCommand) => Effect.Effect<void>;
    readonly syncAppearance: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopWindow") {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  makeComponentLogger("desktop-window");

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
  platform: NodeJS.Platform,
): { icon: string } | Record<string, never> {
  if (platform === "darwin") return {}; // macOS uses .icns from app bundle
  const ext = platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#0a0a0a" : "#ffffff";
}

type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

function windowBoundsEqual(
  left: DesktopAppSettings.DesktopWindowBounds,
  right: DesktopAppSettings.DesktopWindowBounds,
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export function resolveInitialMainWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null,
  displays: readonly DisplayBounds[],
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE {
  if (
    persistedBounds !== null &&
    displays.some((display) => windowUsableOnDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }
  return DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
}

// A self-contained "Connecting to WSL" splash, shown immediately in wsl-only
// mode while the WSL backend (which serves the renderer) cold-boots. Inlined as
// a data URL so it needs no bundled asset and no backend — pure CSS, no JS.
function buildConnectingSplashDataUrl(shouldUseDarkColors: boolean): string {
  const background = getInitialWindowBackgroundColor(shouldUseDarkColors);
  const label = shouldUseDarkColors ? "#9ca3af" : "#6b7280";
  const accent = shouldUseDarkColors ? "#f8fafc" : "#1f2937";
  const track = shouldUseDarkColors ? "rgba(248,250,252,0.18)" : "rgba(31,41,55,0.18)";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%}body{background:${background};color:${label};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.spinner{width:26px;height:26px;border:3px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="spinner"></div><div class="label">Connecting to WSL…</div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function isSameOriginRendererNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  return isTrustedDesktopOriginUrl({
    expectedOriginUrl: input.applicationUrl,
    candidateUrl: input.navigationUrl,
  });
}

export function isRetryableDevelopmentRendererLoadFailure(input: {
  readonly applicationUrl: string;
  readonly errorCode: number;
  readonly isMainFrame: boolean;
  readonly validatedUrl: string;
}): boolean {
  return (
    input.isMainFrame &&
    DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(input.errorCode) &&
    isSameOriginRendererNavigation({
      applicationUrl: input.applicationUrl,
      navigationUrl: input.validatedUrl,
    })
  );
}

export function concealPendingQuitWindow(
  window: Pick<
    Electron.BrowserWindow,
    "isDestroyed" | "isFullScreen" | "setFullScreen" | "setOpacity"
  >,
): DesktopState.PendingQuitWindow | undefined {
  if (window.isDestroyed()) return;
  const wasFullScreen = window.isFullScreen();
  if (wasFullScreen) {
    window.setFullScreen(false);
  }
  // Electron implements window opacity on macOS and Windows. Linux keeps the
  // release-gated quit behavior but cannot make the pending window disappear.
  window.setOpacity(0);
  return {
    show: () => {
      if (!window.isDestroyed()) window.setOpacity(1);
    },
    restoreFullScreen: () => {
      if (wasFullScreen && !window.isDestroyed()) window.setFullScreen(true);
    },
  };
}

function getWindowTitleBarOptions(
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowTitleBarOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: {
        x: 16,
        y: MACOS_WORKSPACE_TOPBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS,
      },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

function syncWindowAppearance(
  window: Electron.BrowserWindow,
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(getInitialWindowBackgroundColor(shouldUseDarkColors));
    const { titleBarOverlay } = getWindowTitleBarOptions(shouldUseDarkColors, platform);
    if (typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

type RevealSubscription = (listener: () => void) => void;

function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const previewManager = yield* PreviewManager.PreviewManager;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const desktopState = yield* DesktopState.DesktopState;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const electronApp = yield* ElectronApp.ElectronApp;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  // Window-side latch for the primary backend's readiness. Set by
  // handleBackendReady (driven by the pool's onReady callback), cleared
  // by handleBackendNotReady (driven by onShutdown). Only consumed by
  // createMainIfBackendReady, which gates the post-readiness window
  // open in development and the macOS "activate without windows" path.
  const backendReadyRef = yield* Ref.make(false);
  // The transient "Connecting to WSL" splash window, tracked separately so it
  // is never mistaken for the real main window.
  const splashWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  // The windows that show the app itself. Others have a look of their own.
  const applicationWindows = new WeakSet<Electron.BrowserWindow>();
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;

  const dismissConnectingSplash = Effect.gen(function* () {
    const splash = yield* Ref.getAndSet(splashWindowRef, Option.none());
    if (Option.isSome(splash) && !splash.value.isDestroyed()) {
      splash.value.close();
    }
  });

  // currentMainOrFirst / focusedMainOrFirst fall back to "any first window",
  // which during WSL-only boot is the connecting splash. The splash is never
  // registered via setMain, so it must be treated as "no real main window" --
  // otherwise ensureMain/activate/dispatchMenuAction latch onto it and never
  // open (or retry) the real main. That is the failure the pool's swallowed
  // post-readiness window-open error would otherwise strand the user in:
  // splash up, backend ready, no main, and activation only re-reveals splash.
  const withoutSplash = (window: Option.Option<Electron.BrowserWindow>) =>
    Ref.get(splashWindowRef).pipe(
      Effect.map((splash) =>
        Option.isSome(splash) && Option.isSome(window) && window.value === splash.value
          ? Option.none<Electron.BrowserWindow>()
          : window,
      ),
    );

  const currentMainWindow = electronWindow.currentMainOrFirst.pipe(Effect.flatMap(withoutSplash));
  const focusedAppWindow = electronWindow.focusedMainOrFirst.pipe(Effect.flatMap(withoutSplash));
  const focusedChatWindow = Effect.map(focusedAppWindow, Option.filter(isChatWindow));
  const focusedMainWindow = Effect.flatMap(focusedAppWindow, (window) =>
    Option.isSome(window) && isChatWindow(window.value)
      ? currentMainWindow
      : Effect.succeed(window),
  );

  const focusedEditor = Effect.gen(function* () {
    const window = yield* focusedAppWindow;
    const focused = Electron.webContents.getFocusedWebContents();
    const inApp =
      Option.isSome(window) &&
      applicationWindows.has(window.value) &&
      focused === window.value.webContents &&
      !focused.focusedFrame?.parent;
    return { focused, inApp };
  });

  /**
   * A window that shows the app itself, hidden until it has painted, under the same rules for
   * every one: preload, sandbox, navigation, context menu, quit shortcut and crash recovery.
   * The caller adds what is its own and then calls `load`.
   */
  const createApplicationWindow = Effect.fn("desktop.window.createApplicationWindow")(function* (
    input: ApplicationWindowInput,
  ) {
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths, environment.platform);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const window = yield* electronWindow.create({
      ...input.options,
      show: false,
      autoHideMenuBar: true,
      ...(environment.platform === "darwin" ? { disableAutoHideCursor: true } : {}),
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      ...iconOption,
      title: environment.displayName,
      ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
      webPreferences: {
        preload: environment.preloadPath,
        scrollBounce: true,
        // The window boots hidden (show: false until ready-to-show), and
        // Chromium throttles hidden renderers: timers coalesce and rAF stops,
        // which stalls first paint. Boot unthrottled; the first-reveal trigger
        // re-enables throttling so a hidden or minimized window goes back to
        // being cheap after it has been shown once.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        // A preview guest's fullscreen request is mirrored onto this embedder,
        // which would otherwise put the whole window into OS fullscreen. With
        // both sides opted out the page fills its webview and the window stays.
        disableHtmlFullscreenWindowResize: true,
        ...input.webPreferences,
      },
    });

    applicationWindows.add(window);
    if (input.role === "chat") addChatWindow(window);
    yield* ipc.registerWindow(window, { allowedOriginUrl: applicationUrl, role: input.role });
    yield* rendererHistory.register(window.webContents, { surface: input.role });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }

    const contextMenuContents = new WeakSet<Electron.WebContents>();
    const quitGuardedPages = new WeakSet<Electron.WebContents>();
    const installContextMenu = (
      ownerWindow: Electron.BrowserWindow,
      contents: Electron.WebContents,
    ): void => {
      if (contextMenuContents.has(contents)) return;
      contextMenuContents.add(contents);
      contents.on("context-menu", (event, params) => {
        event.preventDefault();
        if (contents.isDestroyed() || ownerWindow.isDestroyed()) return;
        // Native editing roles act on the focused contents, which may still be
        // the host renderer when the user right-clicks inside a browser guest.
        contents.focus();

        const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

        if (params.misspelledWord) {
          for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
            menuTemplate.push({
              label: suggestion,
              click: () => {
                if (!contents.isDestroyed()) contents.replaceMisspelling(suggestion);
              },
            });
          }
          if (params.dictionarySuggestions.length === 0) {
            menuTemplate.push({ label: "No suggestions", enabled: false });
          }
          menuTemplate.push({ type: "separator" });
        }

        if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
          menuTemplate.push(
            {
              label: "Copy Link",
              click: () => {
                void runPromise(electronShell.copyText(params.linkURL));
              },
            },
            { type: "separator" },
          );
        }

        if (params.mediaType === "image") {
          menuTemplate.push({
            label: "Copy Image",
            click: () => {
              void runPromise(
                Effect.tryPromise(() => copyContextMenuImage(contents, params)).pipe(
                  Effect.catch(() => logWindowWarning("failed to copy context-menu image")),
                ),
              );
            },
          });
          menuTemplate.push({ type: "separator" });
        }

        const flags = params.editFlags;
        const macField = environment.platform === "darwin" && params.isEditable;
        // The app's rich editors keep their own history and treat some pastes
        // as attachments. Use the same actions as the Edit menu for them.
        const richEditor =
          flags.canEditRichly && contents === window.webContents && !params.frame?.parent;
        const edit = (action: HistoryCommand | "paste-as-text") => () => {
          if (
            !contents.isDestroyed() &&
            Electron.webContents.getFocusedWebContents() === contents &&
            !contents.focusedFrame?.parent
          ) {
            contents.send(MENU_ACTION_CHANNEL, action);
          }
        };
        if (macField) {
          menuTemplate.push(
            richEditor
              ? { label: "Undo", accelerator: "Cmd+Z", click: edit("undo") }
              : { role: "undo", enabled: flags.canUndo },
            richEditor
              ? { label: "Redo", accelerator: "Shift+Cmd+Z", click: edit("redo") }
              : { role: "redo", enabled: flags.canRedo },
            { type: "separator" },
          );
        }
        menuTemplate.push(
          { role: "cut", enabled: flags.canCut },
          { role: "copy", enabled: flags.canCopy },
          { role: "paste", enabled: flags.canPaste },
        );
        if (macField) {
          menuTemplate.push(
            richEditor
              ? {
                  label: "Paste as Text",
                  accelerator: "Cmd+Shift+V",
                  enabled: flags.canPaste,
                  click: edit("paste-as-text"),
                }
              : { role: "pasteAndMatchStyle", enabled: flags.canPaste },
            { role: "delete", enabled: flags.canDelete },
            { type: "separator" },
          );
        }
        menuTemplate.push({ role: "selectAll", enabled: flags.canSelectAll });

        void runPromise(
          electronMenu.popupTemplate({
            window: ownerWindow,
            template: menuTemplate,
            ...(params.frame ? { frame: params.frame } : {}),
          }),
        );
      });
      contents.on("did-create-window", (popup) => {
        installContextMenu(popup, popup.webContents);
      });
    };
    installContextMenu(window, window.webContents);

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (ElectronShell.isSafePageLink(url)) void runPromise(electronShell.openExternal(url));
      return { action: "deny" };
    });
    keepAgentPagesInPlace(window.webContents);
    window.webContents.on("will-navigate", (event, url) => {
      if (
        isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: url,
        })
      ) {
        return;
      }

      event.preventDefault();
      if (ElectronShell.isSafePageLink(url)) void runPromise(electronShell.openExternal(url));
    });
    window.webContents.on("will-redirect", (event) => {
      if (!event.isMainFrame) {
        return;
      }
      if (
        isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: event.url,
        })
      ) {
        return;
      }

      event.preventDefault();
    });

    // Electron's windowMenu close role owns CmdOrCtrl+W. Holding the
    // close-terminal shortcut can outlive the terminal that handled its first
    // press, so reject repeats before they reach the native window accelerator.
    // Deliberate presses still flow through the renderer or native menu.
    // Intercept the quit accelerator before the native menu sees it and apply
    // the configured direct, hold, or double-press behavior.
    let keptBeforeHold: number | null = null;
    const quitShortcutHandler = makeQuitShortcutHandler({
      platform: environment.platform,
      getMode: () =>
        runPromise(
          Effect.map(
            clientSettings.get,
            Option.match({
              onNone: () => DEFAULT_CLIENT_SETTINGS.confirmQuit,
              onSome: (settings) => settings.confirmQuit,
            }),
          ),
        ),
      notify: (hint) => {
        if (!window.isDestroyed()) {
          window.webContents.send(QUIT_SHORTCUT_CHANNEL, hint);
        }
      },
      quitQuestionOpen: () =>
        Ref.getUnsafe(desktopState.quitting) && !!Ref.getUnsafe(desktopState.workflowQuestion),
      // Keep the transparent window focused until the physical shortcut is
      // released so its remaining repeats cannot reach the next app.
      concealWindow: () => {
        keptBeforeHold = Ref.getUnsafe(desktopState.keptWorking);
        const pending = desktopState.pendingQuitWindows;
        if (
          pending.size ||
          Ref.getUnsafe(desktopState.quitting) ||
          Ref.getUnsafe(desktopState.workflowQuestion)
        )
          return;
        try {
          const main = Effect.runSyncWith(context)(electronWindow.main);
          for (const target of new Set([window, ...openChatWindows(), ...Option.toArray(main)])) {
            const concealed = concealPendingQuitWindow(target);
            if (concealed) pending.add(concealed);
          }
        } catch {
          // Losing a window during the hold must not prevent the release timer.
          DesktopState.restorePendingQuitWindows(desktopState);
        }
      },
      quit: () => {
        const kept = keptBeforeHold;
        keptBeforeHold = null;
        // An update's question came up before the keys were let go, and the answer was to stay.
        if (kept !== null && kept !== Ref.getUnsafe(desktopState.keptWorking))
          return DesktopState.restorePendingQuitWindows(desktopState);
        void runPromise(
          electronApp.quit.pipe(
            Effect.matchCauseEffect({
              onFailure: (cause) => {
                DesktopState.restorePendingQuitWindows(desktopState);
                return logWindowWarning("failed to request quit", { cause });
              },
              onSuccess: () => {
                // A veto before our before-quit listener leaves the app running.
                if (!Ref.getUnsafe(desktopState.quitting))
                  DesktopState.restorePendingQuitWindows(desktopState);
                return Effect.void;
              },
            }),
          ),
        );
      },
    });
    window.webContents.on("before-input-event", (event, input) => {
      quitShortcutHandler(event, input);
      if (input.type !== "keyDown" || !input.isAutoRepeat) return;
      const modifier = environment.platform === "darwin" ? input.meta : input.control;
      if (modifier && !input.alt && !input.shift && fixedShortcutKey(input) === "w") {
        event.preventDefault();
      }
    });
    /** The page of a browser tab gets its keys itself, so quitting asks to hold them there too. */
    const guardQuitShortcut = (page: Electron.WebContents) => {
      if (quitGuardedPages.has(page)) return;
      quitGuardedPages.add(page);
      page.on("before-input-event", (event, input) => {
        // Keys an agent sends to a page it drives are not the person's.
        if (page.isFocused() && !isInjectedGuestKey(page)) quitShortcutHandler(event, input);
      });
      page.on("did-create-window", (popup) => guardQuitShortcut(popup.webContents));
    };
    window.webContents.on("input-event", (_event, input) => {
      if (input.type === "gestureScrollEnd") window.webContents.send(TRACKPAD_SCROLL_END_CHANNEL);
    });

    if (environment.platform === "darwin") {
      window.on("enter-full-screen", () => {
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true);
      });
      window.on("leave-full-screen", () => {
        syncMacosWindowButtons(window);
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, false);
      });
    }

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void, never> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) {
        return;
      }
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (window.isDestroyed()) {
        return;
      }
      void window
        .loadURL(input.url(window, rendererRecoveryTimestamps.length))
        .catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) {
        return undefined;
      }

      const retryIndex = Math.min(
        developmentLoadRetryIndex,
        DEVELOPMENT_LOAD_RETRY_DELAYS_MS.length - 1,
      );
      const retryInMs = DEVELOPMENT_LOAD_RETRY_DELAYS_MS[retryIndex] ?? 2_000;
      developmentLoadRetryIndex += 1;
      developmentLoadRetryFiber = runFork(
        Effect.sleep(retryInMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              developmentLoadRetryFiber = undefined;
              if (!window.isDestroyed()) {
                loadApplication();
              }
            }),
          ),
        ),
      );
      return retryInMs;
    };

    window.webContents.on("did-finish-load", () => {
      if (
        environment.isDevelopment &&
        !isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: window.webContents.getURL(),
        })
      ) {
        return;
      }
      clearDevelopmentLoadRetry();
      developmentLoadRetryIndex = 0;
      if (input.role === "main") {
        window.setTitle(environment.displayName);
        window.webContents.send(WINDOW_FOCUS_CHANNEL, window.isFocused());
      }
      if (environment.platform === "darwin") syncMacosWindowButtons(window);
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        const retryInMs =
          environment.isDevelopment &&
          isRetryableDevelopmentRendererLoadFailure({
            applicationUrl,
            errorCode,
            isMainFrame,
            validatedUrl: validatedURL,
          })
            ? scheduleDevelopmentLoadRetry()
            : undefined;
        void runPromise(
          logWindowWarning(`${input.role} window failed to load`, {
            errorCode,
            errorDescription,
            url: validatedURL,
            ...(retryInMs === undefined ? {} : { retryInMs }),
          }),
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      const recoverable =
        details.reason === "crashed" ||
        details.reason === "oom" ||
        details.reason === "killed" ||
        details.reason === "abnormal-exit" ||
        details.reason === "launch-failed" ||
        details.reason === "memory-eviction";
      // Long sessions can OOM the renderer (V8 heap exhaustion from
      // accumulated thread state). Without a reload the user is left staring
      // at a dead white window while agents keep running invisibly, so
      // recover by reloading — the renderer rehydrates from the backend,
      // which is unaffected. Recovery attempts are bounded so a renderer
      // that dies immediately on boot cannot reload-loop forever.
      runFork(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          rendererRecoveryTimestamps = rendererRecoveryTimestamps.filter(
            (timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS,
          );
          const shouldRecover = recoverable && !window.isDestroyed();
          // Past the budget, wait for the oldest attempt to leave the window instead of
          // giving up, so a crash loop backs off but never leaves the window blank.
          const oldestAttempt =
            rendererRecoveryTimestamps.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
              ? rendererRecoveryTimestamps[
                  rendererRecoveryTimestamps.length - RENDERER_RECOVERY_MAX_ATTEMPTS
                ]
              : undefined;
          const reloadInMs =
            oldestAttempt === undefined
              ? RENDERER_RECOVERY_RELOAD_DELAY_MS
              : Math.max(
                  RENDERER_RECOVERY_RELOAD_DELAY_MS,
                  oldestAttempt + RENDERER_RECOVERY_WINDOW_MS - now,
                );
          yield* logWindowWarning(`${input.role} window render process gone`, {
            reason: details.reason,
            exitCode: details.exitCode,
            recovering: shouldRecover,
            ...(shouldRecover ? { reloadInMs } : {}),
          });
          if (!shouldRecover) {
            return;
          }
          rendererRecoveryTimestamps.push(now + reloadInMs);
          yield* Effect.sleep(reloadInMs);
          if (!window.isDestroyed()) {
            loadApplication();
          }
        }),
      );
    });

    const revealSubscribers: RevealSubscription[] = [(fire) => window.once("ready-to-show", fire)];
    if (environment.platform === "linux") {
      revealSubscribers.push((fire) => window.webContents.once("did-finish-load", fire));
    }
    bindFirstRevealTrigger(revealSubscribers, () => {
      // Boot is done; hand the window back to normal hidden-window throttling
      // (see the backgroundThrottling comment on the create options above).
      if (!window.isDestroyed()) {
        window.webContents.setBackgroundThrottling(true);
      }
      void runPromise(input.onFirstReveal(window));
    });
    window.on("closed", () => {
      removeChatWindow(window);
      clearDevelopmentLoadRetry();
    });

    return { window, load: loadApplication, installContextMenu, guardQuitShortcut };
  });

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (): Effect.fn.Return<
    Electron.BrowserWindow,
    DesktopWindowError
  > {
    yield* previewManager.getBrowserSession();
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const persistedSettings = yield* desktopSettings.get;
    const persistedBounds = persistedSettings.mainWindowBounds;
    const displayBoundsResult = yield* Effect.sync(() => {
      try {
        return {
          _tag: "Success" as const,
          bounds: Electron.screen.getAllDisplays().map((display) => display.bounds),
        };
      } catch (cause) {
        return { _tag: "Failure" as const, cause };
      }
    });
    const displayBounds =
      displayBoundsResult._tag === "Success"
        ? displayBoundsResult.bounds
        : yield* logWindowWarning("failed to read connected displays; using defaults", {
            cause: displayBoundsResult.cause,
          }).pipe(Effect.as<readonly Electron.Rectangle[]>([]));
    const initialBounds = resolveInitialMainWindowBounds(persistedBounds, displayBounds);
    const restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;
    if (persistedBounds !== null && initialBounds === DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE) {
      yield* logWindowWarning("saved main window bounds could not be restored; using defaults");
    }
    const { window, load, installContextMenu, guardQuitShortcut } = yield* createApplicationWindow({
      role: "main",
      options: { ...initialBounds, minWidth: 840, minHeight: 620 },
      webPreferences: { webviewTag: true },
      // After a crash the page comes back where the user was. Crashing there again, it starts anew.
      url: (created, recentCrashes) => {
        const lastUrl = created.webContents.getURL();
        return recentCrashes === 1 &&
          isSameOriginRendererNavigation({ applicationUrl, navigationUrl: lastUrl })
          ? lastUrl
          : applicationUrl;
      },
      onFirstReveal: (revealed) =>
        Effect.gen(function* () {
          // Reveal the real window, then close the connecting splash (if any) so the
          // two don't overlap and there's no blank gap between them.
          if (persistedSettings.mainWindowMaximized) revealed.maximize();
          yield* electronWindow.reveal(revealed);
          yield* dismissConnectingSplash;
          yield* chatWindows.restore;
        }),
    });
    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    const readPersistableBounds = (): DesktopAppSettings.DesktopWindowBounds | null => {
      if (window.isDestroyed()) {
        return null;
      }
      const bounds =
        window.isFullScreen() || window.isMaximized() || window.isMinimized()
          ? window.getNormalBounds()
          : window.getBounds();
      return DesktopAppSettings.normalizeMainWindowBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
    };
    const fallbackWindowBounds = boundsPersistenceEnabled ? null : readPersistableBounds();
    const fallbackWindowMaximized = persistedSettings.mainWindowMaximized;
    const persistCurrentBounds = (): Fiber.Fiber<void, never> | undefined => {
      if (!boundsPersistenceEnabled) {
        return pendingBoundsPersistFiber;
      }
      const bounds = readPersistableBounds();
      if (bounds === null) {
        return pendingBoundsPersistFiber;
      }
      pendingBoundsPersistFiber = runFork(
        desktopSettings.setMainWindowBounds(bounds, window.isMaximized()).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            logWindowWarning("failed to persist main window bounds", {
              message: error.message,
            }),
          ),
        ),
      );
      return pendingBoundsPersistFiber;
    };
    const scheduleBoundsPersist = () => {
      if (!boundsPersistenceEnabled) {
        const currentBounds = readPersistableBounds();
        if (
          currentBounds === null ||
          (fallbackWindowBounds !== null &&
            windowBoundsEqual(currentBounds, fallbackWindowBounds) &&
            window.isMaximized() === fallbackWindowMaximized)
        ) {
          return;
        }
      }
      boundsPersistenceEnabled = true;
      if (boundsPersistFiber !== undefined) {
        const fiber = boundsPersistFiber;
        boundsPersistFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      }
      boundsPersistFiber = runFork(
        Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              boundsPersistFiber = undefined;
              void persistCurrentBounds();
            }),
          ),
        ),
      );
    };
    const clearBoundsPersist = () => {
      if (boundsPersistFiber === undefined) {
        return;
      }
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };
    const flushBoundsPersist = Effect.sync(() => {
      clearBoundsPersist();
      return persistCurrentBounds();
    }).pipe(
      Effect.flatMap((fiber) =>
        fiber === undefined ? Effect.void : Fiber.join(fiber).pipe(Effect.asVoid),
      ),
    );
    flushMainWindowBounds = flushBoundsPersist;

    yield* previewManager.setMainWindow(window);
    window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      if (
        !isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: window.webContents.getURL(),
        }) ||
        typeof params.partition !== "string" ||
        !previewManager.isBrowserPartition(params.partition) ||
        isDesktopApplicationSchemeUrl(params.src)
      ) {
        event.preventDefault();
        return;
      }
      // The guest always runs the app's own preload, whatever the element asked for.
      webPreferences.preload = environment.previewPickPreloadPath;
      webPreferences.sandbox = true;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.nodeIntegrationInWorker = false;
      webPreferences.contextIsolation = false;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
      webPreferences.webviewTag = false;
      webPreferences.navigateOnDragDrop = false;
      webPreferences.experimentalFeatures = false;
      delete webPreferences.enableBlinkFeatures;
      webPreferences.disableHtmlFullscreenWindowResize = true;
      // Default mode keys zoom by host across the partition and resets it to app zoom on every
      // cross-document commit; isolated keeps each tab's zoom on its own frame across navigations.
      webPreferences.zoomMode = "isolated";
      webPreferences.additionalArguments = previewPasskeys.bridgeEnabled
        ? [PASSKEY_BRIDGE_ARGUMENT]
        : [];
    });
    window.webContents.on("did-attach-webview", (_event, contents) => {
      installContextMenu(window, contents);
      guardQuitShortcut(contents);
      void runPromise(previewManager.prepareWebview(contents));
    });

    window.on("page-title-updated", (event) => {
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    // While a webview owns focus the page gets no DOM events on a window switch.
    window.on("focus", () => {
      window.webContents.send(WINDOW_FOCUS_CHANNEL, true);
      chatWindows.mainFocused();
    });
    window.on("blur", () => {
      if (!window.webContents.isDestroyed()) window.webContents.send(WINDOW_FOCUS_CHANNEL, false);
    });
    window.on("resize", scheduleBoundsPersist);
    window.on("move", scheduleBoundsPersist);
    window.on("maximize", scheduleBoundsPersist);
    window.on("unmaximize", scheduleBoundsPersist);
    window.on("close", (event) => {
      runFork(flushBoundsPersist);
      // On a Mac the app goes on without its window, and this window's page is what alerts the user
      // and fills the menu bar. Closing it puts it away, so the user still hears from their chats.
      // An update that stops the servers has yet to ask this page about its drawings.
      const leaving =
        Ref.getUnsafe(desktopState.quitting) && !Ref.getUnsafe(desktopState.preparingUpdate);
      if (environment.platform !== "darwin" || leaving) return;
      event.preventDefault();
      const putAway = () => {
        // A question that came up while it left the full screen is on this window.
        if (window.isDestroyed() || Ref.getUnsafe(desktopState.workflowQuestion)) return;
        window.hide();
        chatWindows.mainPutAway(true);
      };
      if (!window.isFullScreen()) return putAway();
      // Hidden while it fills the screen, it would leave an empty black space behind.
      window.once("leave-full-screen", putAway);
      window.setFullScreen(false);
    });
    window.on("show", () => chatWindows.mainPutAway(false));
    if (environment.platform === "darwin") {
      window.on("hide", () => {
        // Electron 44 can keep a hidden guest drawing at display speed. Refresh
        // the host after the native hide finishes. A recording, picture-in-picture
        // or an agent capture owns the window while throttling is off.
        setImmediate(() => {
          if (window.isDestroyed() || window.isVisible()) return;
          const contents = window.webContents;
          if (contents.isDestroyed() || !contents.getBackgroundThrottling()) return;
          contents.setBackgroundThrottling(false);
          contents.setBackgroundThrottling(true);
        });
      });
    }

    window.on("closed", () => {
      clearBoundsPersist();
      void runPromise(electronWindow.clearMain(Option.some(window)));
    });

    load();
    if (environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    return window;
  });

  const createMain = Effect.gen(function* () {
    const window = yield* createWindow();
    yield* electronWindow.setMain(window);
    yield* logWindowInfo("main window created");
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  const ensureMain = Effect.gen(function* () {
    yield* Deferred.await(desktopState.windowsCanOpen);
    const existingWindow = yield* currentMainWindow;
    if (Option.isSome(existingWindow)) {
      return existingWindow.value;
    }
    return yield* createMain;
  }).pipe(Effect.withSpan("desktop.window.ensureMain"));

  const revealOrCreateMain = Effect.gen(function* () {
    const window = yield* ensureMain;
    yield* electronWindow.reveal(window);
    return window;
  }).pipe(Effect.withSpan("desktop.window.revealOrCreateMain"));

  /** The usable area of every screen, the main one first; none when they cannot be read. */
  const screens = (): ReadonlyArray<DisplayBounds> => {
    try {
      const primary = Electron.screen.getPrimaryDisplay().id;
      return Electron.screen
        .getAllDisplays()
        .toSorted((left, right) => Number(right.id === primary) - Number(left.id === primary))
        .map((display) => display.workArea);
    } catch {
      return [];
    }
  };

  const chatWindows = yield* makeDesktopChatWindows({
    create: Effect.fn("desktop.window.createChatWindow")(function* (request, show) {
      const applicationUrl = getDesktopUrl(environment.isDevelopment);
      const { window, load } = yield* createApplicationWindow({
        role: "chat",
        options: {
          ...request.bounds,
          minWidth: MIN_CHAT_WINDOW_SIZE.width,
          minHeight: MIN_CHAT_WINDOW_SIZE.height,
        },
        webPreferences: { webviewTag: false, additionalArguments: [CHAT_WINDOW_ARGUMENT] },
        // After a crash the window comes back at the chat it had moved to, not the first one.
        url: (created) =>
          chatWindowUrl(
            applicationUrl,
            chatFromWindowUrl(created.webContents.getURL()) ?? request.chat,
          ),
        onFirstReveal: show,
      });
      // Preview tabs belong to the main window; nothing may embed a page here.
      window.webContents.on("will-attach-webview", (event) => event.preventDefault());
      load();
      return window;
    }),
    reveal: electronWindow.reveal,
    main: electronWindow.main,
    revealOrCreateMain,
    settings: desktopSettings,
    quitting: () => Ref.getUnsafe(desktopState.quitting),
    screens,
    screenOf: (window) => {
      try {
        return Electron.screen.getDisplayMatching(window.getBounds()).workArea;
      } catch {
        return null;
      }
    },
  });

  // The page comes with the app and shows other computers' chats without the local server, so a
  // window that is asked for opens while that server is down. Development serves the page itself,
  // and a WSL-only start has its splash until the server is up.
  const waitingForBackend = Effect.gen(function* () {
    // A click on the Dock icon or a link can ask before the start got this far.
    yield* Deferred.await(desktopState.windowsCanOpen);
    if (yield* Ref.get(backendReadyRef)) return false;
    const settings = yield* desktopSettings.get;
    if (!settings.localEnvironmentEnabled) return false;
    return environment.isDevelopment || (settings.wslOnly && settings.wslBackendEnabled);
  });

  const createMainIfBackendReady = Effect.gen(function* () {
    if (yield* waitingForBackend) return;
    const existingWindow = yield* currentMainWindow;
    if (Option.isSome(existingWindow)) return;
    yield* createMain;
  }).pipe(Effect.withSpan("desktop.window.createMainIfBackendReady"));

  const showConnectingSplash = Effect.gen(function* () {
    // Only when nothing is shown yet: no real window, no existing splash.
    const existingSplash = yield* Ref.get(splashWindowRef);
    if (Option.isSome(existingSplash)) return;
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) return;

    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const splash = yield* electronWindow.create({
      width: 360,
      height: 220,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      center: true,
      show: false,
      skipTaskbar: false,
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      title: environment.displayName,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        webviewTag: false,
      },
    });
    splash.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    splash.webContents.on("will-navigate", (event) => event.preventDefault());
    splash.webContents.on("will-redirect", (event) => event.preventDefault());
    splash.webContents.on("will-attach-webview", (event) => event.preventDefault());
    yield* rendererHistory.register(splash.webContents, { surface: "splash" });
    yield* Ref.set(splashWindowRef, Option.some(splash));
    splash.once("closed", () => {
      void runPromise(Ref.set(splashWindowRef, Option.none()));
    });
    splash.once("ready-to-show", () => {
      if (!splash.isDestroyed()) {
        splash.show();
      }
    });
    void splash.loadURL(buildConnectingSplashDataUrl(shouldUseDarkColors));
    yield* logWindowInfo("connecting splash shown");
  }).pipe(
    // The splash is best-effort UX — never let it fail startup.
    Effect.catch((error) =>
      logWindowWarning("failed to show connecting splash", { message: error.message }),
    ),
    Effect.withSpan("desktop.window.showConnectingSplash"),
  );

  const dispatchRendererEvent = Effect.fn("desktop.window.dispatchRendererEvent")(function* (
    channel: string,
    payload: unknown,
    { reveal = true }: { readonly reveal?: boolean } = {},
  ) {
    const existingWindow = yield* reveal ? focusedMainWindow : electronWindow.main;
    if (Option.isNone(existingWindow) && (!reveal || (yield* waitingForBackend))) return;
    const targetWindow = Option.isSome(existingWindow) ? existingWindow.value : yield* ensureMain;
    if (targetWindow.isDestroyed()) return;
    const send = Effect.sync(() => {
      if (targetWindow.isDestroyed()) return;
      if (Option.isNone(existingWindow) && payload === "open-settings") {
        // A new window starts listening only after this load, so its address carries the request.
        const url = `${getDesktopUrl(environment.isDevelopment)}#/settings`;
        void targetWindow.loadURL(url).catch(() => undefined);
        return;
      }
      targetWindow.webContents.send(channel, payload);
    });
    // The renderer must learn about the event even when another process refuses to
    // yield the foreground, so send first and treat the reveal as best effort.
    const dispatch = reveal
      ? send.pipe(Effect.andThen(electronWindow.reveal(targetWindow).pipe(Effect.ignoreCause)))
      : send;
    if (targetWindow.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once("did-finish-load", () => void runPromise(dispatch));
      return;
    }
    yield* dispatch;
  });

  return DesktopWindow.of({
    createMain,
    ensureMain,
    revealOrCreateMain,
    prepareCaptureReveal: Effect.gen(function* () {
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow)) {
        yield* electronWindow.prepareReveal(existingWindow.value);
      }
    }),
    activate: Effect.gen(function* () {
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow)) {
        yield* electronWindow.reveal(existingWindow.value);
        return;
      }
      // No real main window yet. While the backend is still cold-booting,
      // re-reveal the connecting splash so taskbar/dock activation brings it
      // back instead of doing nothing. Once the backend is ready we fall
      // through to (re)create the real main -- including retrying a previously
      // failed open the pool swallowed -- rather than latching onto the splash.
      const backendReady = yield* Ref.get(backendReadyRef);
      if (!backendReady) {
        const splash = yield* Ref.get(splashWindowRef);
        if (Option.isSome(splash)) {
          yield* electronWindow.reveal(splash.value);
          return;
        }
      }
      yield* createMainIfBackendReady;
    }).pipe(Effect.withSpan("desktop.window.activate")),
    createMainIfBackendReady,
    showConnectingSplash,
    handleBackendReady: Effect.fn("desktop.window.handleBackendReady")(function* (httpBaseUrl) {
      yield* Ref.set(backendReadyRef, true);
      yield* logWindowInfo("backend ready", { source: "http", url: httpBaseUrl.href });
      yield* createMainIfBackendReady;
    }),
    handleBackendNotReady: Ref.set(backendReadyRef, false).pipe(
      Effect.withSpan("desktop.window.handleBackendNotReady"),
    ),
    chatWindows,
    flushMainWindowBounds: Effect.suspend(() => flushMainWindowBounds).pipe(
      Effect.andThen(chatWindows.flush),
      Effect.withSpan("desktop.window.flushMainWindowBounds"),
    ),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action, options) {
      yield* Effect.annotateCurrentSpan({ action });
      if (action === "paste-as-text" && environment.platform === "darwin") {
        const { focused, inApp } = yield* focusedEditor;
        // A page or popup has no composer to arm and needs a plain-text
        // paste at the original target, even when it owns a separate window.
        if (focused && !inApp) {
          if (!focused.isDestroyed()) focused.pasteAndMatchStyle();
          return;
        }
      }
      // An action that must not move focus is about whatever has it.
      const chat = options?.reveal === false ? yield* focusedChatWindow : Option.none();
      if (Option.isSome(chat)) {
        chat.value.webContents.send(MENU_ACTION_CHANNEL, action);
        return;
      }
      yield* dispatchRendererEvent(MENU_ACTION_CHANNEL, action, options);
    }),
    dispatchSnapShotEvent: Effect.fn("desktop.window.dispatchSnapShotEvent")(function* (event) {
      yield* Effect.annotateCurrentSpan({
        event: event.type,
        captureId: "id" in event ? (event.id ?? null) : null,
      });
      yield* dispatchRendererEvent(SNAP_SHOT_EVENT_CHANNEL, event, {
        reveal: event.type === "started",
      });
    }),
    zoomMain: Effect.fn("desktop.window.zoomMain")(function* (direction) {
      yield* Effect.annotateCurrentSpan({ direction });
      const window = yield* focusedAppWindow;
      if (Option.isNone(window) || window.value.isDestroyed()) {
        return;
      }
      const webContents = window.value.webContents;
      // Same step size as the Electron zoomIn/zoomOut menu roles.
      webContents.setZoomLevel(
        direction === "reset" ? 0 : webContents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5),
      );
      if (environment.platform === "darwin") {
        // The app's windows share one origin and so one zoom level.
        const main = yield* electronWindow.main;
        new Set([window.value, ...Option.toArray(main), ...openChatWindows()]).forEach(
          syncMacosWindowButtons,
        );
      }
      // Chromium pushes the new level down to embedded guests, which would zoom
      // the previewed page along with the app UI. The preview browser keeps its
      // own zoom, so put each guest back where the preview left it.
      yield* previewManager.reapplyZoom();
    }),
    runMainContentsCommand: Effect.fn("desktop.window.runMainContentsCommand")(function* (command) {
      yield* Effect.annotateCurrentSpan({ command });
      // A chat window or the registered main window, never just the focused one: with an
      // OAuth popup focused, Reload would otherwise reload the popup mid sign-in.
      const chat = yield* focusedChatWindow;
      const window = Option.isSome(chat) ? chat : yield* electronWindow.main;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      const webContents = window.value.webContents;
      if (command === "toggleDevTools") return webContents.toggleDevTools();
      if (yield* Ref.get(desktopState.quitting)) return;
      const unsaved = yield* flushRendererStorage(window.value);
      if (window.value.isDestroyed() || (yield* Ref.get(desktopState.quitting))) return;
      if (unsaved && !(yield* confirmWorkflowLoss(window.value, dialog, desktopState, "reload")))
        return;
      if (webContents.isDestroyed() || (yield* Ref.get(desktopState.quitting))) return;
      if (command === "reload") webContents.reload();
      else webContents.reloadIgnoringCache();
    }),
    runHistoryCommand: Effect.fn("desktop.window.runHistoryCommand")(function* (command) {
      yield* Effect.annotateCurrentSpan({ command });
      const { focused, inApp } = yield* focusedEditor;
      if (inApp && focused) {
        focused.send(MENU_ACTION_CHANNEL, command);
        return;
      }
      Electron.Menu.sendActionToFirstResponder(`${command}:`);
    }),
    syncAppearance: Effect.gen(function* () {
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      // A popup or a capture has no title bar of ours to recolor, and asking for it throws.
      yield* electronWindow.syncAllAppearance((window) =>
        applicationWindows.has(window)
          ? syncWindowAppearance(window, shouldUseDarkColors, environment.platform)
          : Effect.void,
      );
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
