import { DESKTOP_MEDIA_MAX_BYTES } from "./desktopMediaLimits.ts";
import type {
  DesktopBridge,
  DesktopCopyFileBridge,
  DesktopServerTrouble,
  DesktopChatWindow,
  DesktopConnectionWakeupReason,
  DesktopNotificationResponse,
  DesktopPreviewOpenLinkEvent,
  DesktopPreviewPointerEvent,
  DesktopPreviewRecordingInputEvent,
  DesktopPreviewRecordingFrame,
  DesktopPreviewTabState,
  DesktopSnapShotEvent,
} from "@t3tools/contracts";
import { exposeClerkBridge } from "@clerk/electron/preload";
import { contextBridge, ipcRenderer as electronIpc, webFrame, webUtils } from "electron";

import { chatWindowBridge } from "./chatWindowBridge.ts";
import * as IpcChannels from "./ipc/channels.ts";
import { plainIpcRenderer } from "./ipc/plainInvoke.ts";
import { shouldExposeDesktopPreloadApi } from "./ipc/trustedOrigin.ts";
import { mergeLegacyLocalStorage } from "./legacyLocalStorageMerge.ts";

const ipcRenderer = plainIpcRenderer(electronIpc);

const SNAP_SHOT_EVENT_TYPES = new Set([
  "requested",
  "started",
  "ready",
  "failed",
  "shortcut-changed",
]);
function isSnapShotEvent(value: unknown): value is DesktopSnapShotEvent {
  if (typeof value !== "object" || value === null) return false;
  const { type, id } = value as { type?: unknown; id?: unknown };
  return (
    typeof type === "string" &&
    SNAP_SHOT_EVENT_TYPES.has(type) &&
    (id === undefined || typeof id === "string")
  );
}

const preloadProcess = process as NodeJS.Process & {
  readonly contextIsolated?: boolean;
  readonly isMainFrame?: boolean;
};

const canExposeDesktopApi = shouldExposeDesktopPreloadApi({
  contextIsolated: preloadProcess.contextIsolated,
  isMainFrame: preloadProcess.isMainFrame,
  hasWindow: typeof window !== "undefined",
  isTopWindow: typeof window !== "undefined" ? window.top === window : undefined,
  locationHref: typeof window !== "undefined" ? window.location?.href : undefined,
});

if (canExposeDesktopApi) {
  // Ad-hoc signed builds cannot hold macOS passkey entitlements, so keep Clerk passkeys off.
  exposeClerkBridge({ passkeys: false });

  // Runs before any app script reads localStorage. See DesktopLegacyLocalStorage.
  try {
    const legacyItems: unknown = ipcRenderer.sendSync(
      IpcChannels.TAKE_LEGACY_LOCAL_STORAGE_CHANNEL,
    );
    if (typeof legacyItems === "object" && legacyItems !== null) {
      if (mergeLegacyLocalStorage(window.localStorage, legacyItems as Record<string, string>)) {
        void ipcRenderer.invoke(IpcChannels.COMPLETE_LEGACY_LOCAL_STORAGE_CHANNEL);
      }
    }
  } catch {
    // Best effort: the app still starts on the V2 profile's own storage.
  }

  const clientPlatform = preloadProcess.platform;

  if (clientPlatform === "darwin" && typeof window !== "undefined") {
    // Native window buttons do not scale with Chromium zoom. Keep their reserved
    // space in native points, including when a zoomed page is reloaded.
    const syncWindowControlInset = () => {
      document.documentElement.style.setProperty(
        "--desktop-window-controls-inset",
        `${90 / webFrame.getZoomFactor()}px`,
      );
    };
    window.addEventListener("DOMContentLoaded", syncWindowControlInset, { once: true });
    window.addEventListener("resize", syncWindowControlInset);
  }

  // Toggling this setting relaunches the app; cache per window to avoid repeated sync IPC.
  let cachedLocalEnvironmentEnabled: boolean | undefined;

  // Keep the latest native focus across chat switches without synchronous IPC.
  let windowFocused: boolean | undefined;
  const focusListeners = new Set<() => void>();
  ipcRenderer.on(IpcChannels.WINDOW_FOCUS_CHANNEL, (_event, focused: unknown) => {
    if (typeof focused !== "boolean" || focused === windowFocused) return;
    windowFocused = focused;
    for (const listener of focusListeners) listener();
  });

  // A DOM event reaches the same contextual handlers as a host key, without
  // typing a second time or routing native input straight back into the guest.
  ipcRenderer.on(
    IpcChannels.PREVIEW_SHORTCUT_CHANNEL,
    (_event, tabId: string, key: KeyboardEventInit) => {
      const page = document.activeElement;
      if (page?.tagName !== "WEBVIEW" || page.getAttribute("data-preview-tab") !== tabId) return;
      page.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true }));
    },
  );

  const bridge: DesktopBridge = {
    prepareDesktopMedia: (input) => {
      if (
        !(input.bytes instanceof Uint8Array) ||
        input.bytes.byteLength === 0 ||
        input.bytes.byteLength > DESKTOP_MEDIA_MAX_BYTES ||
        typeof input.name !== "string" ||
        input.name.length > 255 ||
        typeof input.mimeType !== "string" ||
        input.mimeType.length > 100
      )
        return Promise.reject(new Error("Invalid media data."));
      return ipcRenderer.invoke(IpcChannels.PREPARE_DESKTOP_MEDIA_CHANNEL, input);
    },
    dragDesktopMedia: (token) => ipcRenderer.send(IpcChannels.DRAG_DESKTOP_MEDIA_CHANNEL, token),
    previewDesktopMedia: (token) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_DESKTOP_MEDIA_CHANNEL, token),
    closeDesktopMediaPreview: (token) =>
      ipcRenderer.invoke(IpcChannels.CLOSE_DESKTOP_MEDIA_PREVIEW_CHANNEL, token),
    writeLocalStorage: () => ipcRenderer.invoke(IpcChannels.WRITE_LOCAL_STORAGE_CHANNEL),
    ...(clientPlatform === "darwin"
      ? {
          getFileExecuteBits: async (file) => {
            const path = webUtils.getPathForFile(file);
            return path
              ? ipcRenderer.invoke(IpcChannels.DROPPED_FILE_EXECUTE_BITS_CHANNEL, path)
              : 0;
          },
          copyFile: {
            prepareOriginalDrag: (ticket) =>
              ipcRenderer.invoke(IpcChannels.PREPARE_ORIGINAL_DRAG_CHANNEL, ticket),
            prepareDrag: (name, bytes) => {
              if (
                typeof name !== "string" ||
                name.length > 255 ||
                !(bytes instanceof Uint8Array) ||
                bytes.byteLength > DESKTOP_MEDIA_MAX_BYTES
              )
                return Promise.reject(new Error("Invalid file data."));
              return ipcRenderer.invoke(IpcChannels.PREPARE_DESKTOP_MEDIA_CHANNEL, {
                name,
                bytes,
                mimeType: "application/octet-stream",
                dragOnly: true,
              });
            },
            original: (path) => ipcRenderer.invoke(IpcChannels.COPY_ORIGINAL_FILE_CHANNEL, path),
            start: () => ipcRenderer.invoke(IpcChannels.START_FILE_COPY_CHANNEL),
            write: (token, bytes) =>
              ipcRenderer.invoke(IpcChannels.WRITE_FILE_COPY_CHANNEL, { token, bytes }),
            finish: (token, name) =>
              ipcRenderer.invoke(IpcChannels.FINISH_FILE_COPY_CHANNEL, { token, name }),
            drop: (token) => ipcRenderer.invoke(IpcChannels.DROP_FILE_COPY_CHANNEL, token),
          } satisfies DesktopCopyFileBridge,
        }
      : {}),
    getAppBranding: () => {
      const result = ipcRenderer.sendSync(IpcChannels.GET_APP_BRANDING_CHANNEL);
      if (typeof result !== "object" || result === null) {
        return null;
      }
      return result as ReturnType<DesktopBridge["getAppBranding"]>;
    },
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    getClientPlatform: () => clientPlatform,
    setNotificationBadge: (badge) =>
      ipcRenderer.invoke(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, badge),
    onNotificationBadgeClear: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.SET_NOTIFICATION_BADGE_CHANNEL, handler);
    },
    setKeepAwake: (work) => ipcRenderer.invoke(IpcChannels.SET_KEEP_AWAKE_CHANNEL, work),
    setMenuBarStatus: (status) =>
      ipcRenderer.invoke(IpcChannels.SET_MENU_BAR_STATUS_CHANNEL, status),
    onMenuBarOpenChat: (listener) => {
      const handler = (_event: unknown, chat: { environmentId: string; threadId: string }) =>
        listener(chat);
      ipcRenderer.on(IpcChannels.MENU_BAR_OPEN_CHAT_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.MENU_BAR_OPEN_CHAT_CHANNEL, handler);
    },
    showNotification: (notification) =>
      ipcRenderer.invoke(IpcChannels.SHOW_NOTIFICATION_CHANNEL, notification),
    closeNotification: (id) => ipcRenderer.invoke(IpcChannels.CLOSE_NOTIFICATION_CHANNEL, id),
    focusNotificationWindow: () =>
      ipcRenderer.invoke(IpcChannels.FOCUS_NOTIFICATION_WINDOW_CHANNEL),
    onNotificationResponse: (listener) => {
      const handler = (_event: unknown, response: DesktopNotificationResponse) =>
        listener(response);
      ipcRenderer.on(IpcChannels.NOTIFICATION_RESPONSE_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.NOTIFICATION_RESPONSE_CHANNEL, handler);
    },
    onTrackpadScrollEnd: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IpcChannels.TRACKPAD_SCROLL_END_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.TRACKPAD_SCROLL_END_CHANNEL, handler);
    },
    onConnectionWakeup: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, reason: unknown) => {
        if (reason === "resume" || reason === "unlock-screen" || reason === "network-changed") {
          listener(reason as DesktopConnectionWakeupReason);
        }
      };
      ipcRenderer.on(IpcChannels.CONNECTION_WAKEUP_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.CONNECTION_WAKEUP_CHANNEL, handler);
    },
    getSystemLocale: () => {
      const result = ipcRenderer.sendSync(IpcChannels.GET_SYSTEM_LOCALE_CHANNEL);
      return typeof result === "string" ? result : null;
    },
    getLocalEnvironmentBootstraps: () => {
      const result = ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL);
      if (!Array.isArray(result)) {
        return [];
      }
      return result as ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
    },
    onLocalEnvironmentBootstrapsChanged: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANGED_CHANNEL, handler);
      return () =>
        ipcRenderer.removeListener(
          IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANGED_CHANNEL,
          handler,
        );
    },
    getServerTrouble: () => ipcRenderer.invoke(IpcChannels.GET_SERVER_TROUBLE_CHANNEL),
    onServerTrouble: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, trouble: unknown) =>
        listener(trouble as DesktopServerTrouble | null);
      ipcRenderer.on(IpcChannels.SERVER_TROUBLE_CHANNEL, handler);
      return () => ipcRenderer.removeListener(IpcChannels.SERVER_TROUBLE_CHANNEL, handler);
    },
    takeSettingsRepairs: () => ipcRenderer.invoke(IpcChannels.TAKE_SETTINGS_REPAIRS_CHANNEL),
    restartServer: () => ipcRenderer.invoke(IpcChannels.RESTART_SERVER_CHANNEL),
    getLocalEnvironmentBearerToken: (refused) =>
      ipcRenderer.invoke(IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL, refused),
    getLocalEnvironmentEnabled: () => {
      cachedLocalEnvironmentEnabled ??=
        ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL) !== false;
      return cachedLocalEnvironmentEnabled;
    },
    setLocalEnvironmentEnabled: (enabled) => {
      cachedLocalEnvironmentEnabled = undefined;
      return ipcRenderer.invoke(IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL, enabled);
    },
    getHostEnvironmentId: () => ipcRenderer.invoke(IpcChannels.GET_HOST_ENVIRONMENT_ID_CHANNEL),
    getClientSettings: () => ipcRenderer.invoke(IpcChannels.GET_CLIENT_SETTINGS_CHANNEL),
    setClientSettings: (settings) =>
      ipcRenderer.invoke(IpcChannels.SET_CLIENT_SETTINGS_CHANNEL, settings),
    requestSnapShotPermissions: (includeAccessibility) =>
      ipcRenderer.invoke(IpcChannels.REQUEST_SNAP_SHOT_PERMISSIONS_CHANNEL, includeAccessibility),
    getSnapShotState: () => ipcRenderer.invoke(IpcChannels.GET_SNAP_SHOT_STATE_CHANNEL),
    setupSnapShot: (action) => ipcRenderer.invoke(IpcChannels.SETUP_SNAP_SHOT_CHANNEL, action),
    previewSnapShotConfig: (request) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SNAP_SHOT_CONFIG_CHANNEL, request),
    applySnapShotConfig: (id) => ipcRenderer.invoke(IpcChannels.APPLY_SNAP_SHOT_CONFIG_CHANNEL, id),
    checkSnapShotShortcut: (shortcut) =>
      ipcRenderer.invoke(IpcChannels.CHECK_SNAP_SHOT_SHORTCUT_CHANNEL, shortcut),
    setSnapShotShortcutSuppressed: (suppressed) =>
      ipcRenderer.invoke(IpcChannels.SET_SNAP_SHOT_SHORTCUT_SUPPRESSED_CHANNEL, suppressed),
    listPendingSnapShots: () => ipcRenderer.invoke(IpcChannels.LIST_PENDING_SNAP_SHOTS_CHANNEL),
    readSnapShot: (id) => ipcRenderer.invoke(IpcChannels.READ_SNAP_SHOT_CHANNEL, id),
    setSnapShotAnimationDestination: (destination) =>
      ipcRenderer.invoke(IpcChannels.SET_SNAP_SHOT_ANIMATION_DESTINATION_CHANNEL, destination),
    dismissSnapShotAnimation: (id) =>
      ipcRenderer.invoke(IpcChannels.DISMISS_SNAP_SHOT_ANIMATION_CHANNEL, id),
    acknowledgeSnapShot: (id) => ipcRenderer.invoke(IpcChannels.ACKNOWLEDGE_SNAP_SHOT_CHANNEL, id),
    getConnectionCatalog: () => ipcRenderer.invoke(IpcChannels.GET_CONNECTION_CATALOG_CHANNEL),
    setConnectionCatalog: (catalog) =>
      ipcRenderer.invoke(IpcChannels.SET_CONNECTION_CATALOG_CHANNEL, catalog),
    clearConnectionCatalog: () => ipcRenderer.invoke(IpcChannels.CLEAR_CONNECTION_CATALOG_CHANNEL),
    discoverSshHosts: () => ipcRenderer.invoke(IpcChannels.DISCOVER_SSH_HOSTS_CHANNEL),
    resolveSshHost: (alias) => ipcRenderer.invoke(IpcChannels.RESOLVE_SSH_HOST_CHANNEL, alias),
    ensureSshEnvironment: async (target, options) =>
      unwrapEnsureSshEnvironmentResult(
        await ipcRenderer.invoke(IpcChannels.ENSURE_SSH_ENVIRONMENT_CHANNEL, {
          target,
          ...(options === undefined ? {} : { options }),
        }),
      ),
    disconnectSshEnvironment: (target) =>
      ipcRenderer.invoke(IpcChannels.DISCONNECT_SSH_ENVIRONMENT_CHANNEL, target),
    fetchSshEnvironmentDescriptor: (httpBaseUrl) =>
      ipcRenderer.invoke(IpcChannels.FETCH_SSH_ENVIRONMENT_DESCRIPTOR_CHANNEL, { httpBaseUrl }),
    bootstrapSshBearerSession: (httpBaseUrl, credential) =>
      ipcRenderer.invoke(IpcChannels.BOOTSTRAP_SSH_BEARER_SESSION_CHANNEL, {
        httpBaseUrl,
        credential,
      }),
    fetchSshSessionState: (httpBaseUrl, bearerToken) =>
      ipcRenderer.invoke(IpcChannels.FETCH_SSH_SESSION_STATE_CHANNEL, { httpBaseUrl, bearerToken }),
    issueSshWebSocketTicket: (httpBaseUrl, bearerToken) =>
      ipcRenderer.invoke(IpcChannels.ISSUE_SSH_WEBSOCKET_TOKEN_CHANNEL, {
        httpBaseUrl,
        bearerToken,
      }),
    onSshPasswordPrompt: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
        if (typeof request !== "object" || request === null) return;
        listener(request as Parameters<typeof listener>[0]);
      };

      ipcRenderer.on(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
      };
    },
    resolveSshPasswordPrompt: (requestId, password) =>
      ipcRenderer.invoke(IpcChannels.RESOLVE_SSH_PASSWORD_PROMPT_CHANNEL, { requestId, password }),
    getServerExposureState: () => ipcRenderer.invoke(IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL),
    setServerExposureMode: (mode) =>
      ipcRenderer.invoke(IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL, mode),
    setTailscaleServeEnabled: (input) =>
      ipcRenderer.invoke(IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL, input),
    getAdvertisedEndpoints: () => ipcRenderer.invoke(IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL),
    getWslState: () => ipcRenderer.invoke(IpcChannels.GET_WSL_STATE_CHANNEL),
    setWslBackendEnabled: (enabled) =>
      ipcRenderer.invoke(IpcChannels.SET_WSL_BACKEND_ENABLED_CHANNEL, enabled),
    setWslDistro: (distro) => ipcRenderer.invoke(IpcChannels.SET_WSL_DISTRO_CHANNEL, distro),
    setWslOnly: (enabled) => ipcRenderer.invoke(IpcChannels.SET_WSL_ONLY_CHANNEL, enabled),
    pickFolder: (options) => ipcRenderer.invoke(IpcChannels.PICK_FOLDER_CHANNEL, options),
    pickProjectFavicon: (initialPath) =>
      ipcRenderer.invoke(IpcChannels.PICK_PROJECT_FAVICON_CHANNEL, initialPath),
    pickThemeFiles: () => ipcRenderer.invoke(IpcChannels.PICK_THEME_FILES_CHANNEL, undefined),
    readClipboardFiles: () =>
      ipcRenderer.invoke(IpcChannels.READ_CLIPBOARD_FILES_CHANNEL, undefined),
    setTheme: (theme) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, theme),
    showContextMenu: (items, position) =>
      ipcRenderer.invoke(IpcChannels.CONTEXT_MENU_CHANNEL, {
        items,
        ...(position === undefined ? {} : { position }),
      }),
    receiveProviderAuthCallback: (url: string) =>
      ipcRenderer.invoke(IpcChannels.RECEIVE_PROVIDER_AUTH_CALLBACK_CHANNEL, url),
    cancelProviderAuthCallback: (url: string) =>
      ipcRenderer.invoke(IpcChannels.CANCEL_PROVIDER_AUTH_CALLBACK_CHANNEL, url),
    openExternal: (url: string) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
    checkSystemPermission: (pane: string) =>
      ipcRenderer.invoke(IpcChannels.CHECK_SYSTEM_PERMISSION_CHANNEL, pane),
    openSystemSettings: (pane: string) =>
      ipcRenderer.invoke(IpcChannels.OPEN_SYSTEM_SETTINGS_CHANNEL, pane),
    probeRemoteEditors: () =>
      ipcRenderer.invoke(IpcChannels.PROBE_REMOTE_EDITORS_CHANNEL, undefined),
    pasteAsText: () => ipcRenderer.invoke(IpcChannels.PASTE_AS_TEXT_CHANNEL, undefined),
    onMenuAction: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, action: unknown) => {
        if (typeof action !== "string") return;
        listener(action);
      };

      ipcRenderer.on(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
      };
    },
    onSnapShotEvent: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
        if (!isSnapShotEvent(event)) return;
        listener(event);
      };

      ipcRenderer.on(IpcChannels.SNAP_SHOT_EVENT_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.SNAP_SHOT_EVENT_CHANNEL, wrappedListener);
      };
    },
    onQuitShortcut: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, hint: unknown) => {
        if (typeof hint !== "object" || hint === null || !("state" in hint)) return;
        if (hint.state === "up") {
          listener({ state: "up" });
          return;
        }
        if (
          hint.state === "down" &&
          "mode" in hint &&
          (hint.mode === "hold" || hint.mode === "double-click")
        ) {
          listener({ state: "down", mode: hint.mode });
        }
      };

      ipcRenderer.on(IpcChannels.QUIT_SHORTCUT_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.QUIT_SHORTCUT_CHANNEL, wrappedListener);
      };
    },
    windowFocus: {
      get: () => windowFocused,
      subscribe(listener) {
        focusListeners.add(listener);
        return () => {
          focusListeners.delete(listener);
        };
      },
    },
    onPageUnseen: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, unseen: unknown) => {
        if (typeof unseen === "boolean") listener(unseen);
      };

      ipcRenderer.on(IpcChannels.PAGE_UNSEEN_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.PAGE_UNSEEN_CHANNEL, wrappedListener);
      };
    },
    getWindowFullscreenState: () =>
      ipcRenderer.sendSync(IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL) === true,
    onWindowFullscreenStateChange: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, fullscreen: unknown) => {
        if (typeof fullscreen !== "boolean") return;
        listener(fullscreen);
      };

      ipcRenderer.on(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
      };
    },
    getUpdateState: () => ipcRenderer.invoke(IpcChannels.UPDATE_GET_STATE_CHANNEL),
    setUpdateChannel: (channel) =>
      ipcRenderer.invoke(IpcChannels.UPDATE_SET_CHANNEL_CHANNEL, channel),
    checkForUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK_CHANNEL),
    downloadUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD_CHANNEL),
    installUpdate: () => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL_CHANNEL),
    installUpdateWhenIdle: () => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL_WHEN_IDLE_CHANNEL),
    cancelUpdateWhenIdle: () => ipcRenderer.invoke(IpcChannels.UPDATE_CANCEL_WHEN_IDLE_CHANNEL),
    cliCommand: {
      getState: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_GET_STATE_CHANNEL),
      install: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_INSTALL_CHANNEL),
      uninstall: () => ipcRenderer.invoke(IpcChannels.CLI_COMMAND_UNINSTALL_CHANNEL),
    },
    onUpdateState: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        if (typeof state !== "object" || state === null) return;
        listener(state as Parameters<typeof listener>[0]);
      };

      ipcRenderer.on(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(IpcChannels.UPDATE_STATE_CHANNEL, wrappedListener);
      };
    },
    webLinks: {
      setReady: (ready) => ipcRenderer.invoke(IpcChannels.WEB_LINK_READY_CHANNEL, ready),
      onOpen: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, url: unknown) => {
          if (typeof url === "string") listener(url);
        };
        ipcRenderer.on(IpcChannels.WEB_LINK_OPEN_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(IpcChannels.WEB_LINK_OPEN_CHANNEL, wrappedListener);
        };
      },
    },
    appActivation: {
      setReady: (ready) =>
        ipcRenderer.invoke(IpcChannels.DESKTOP_APP_ACTIVATION_READY_CHANNEL, ready),
      complete: (response) =>
        ipcRenderer.invoke(IpcChannels.DESKTOP_APP_ACTIVATION_COMPLETE_CHANNEL, response),
      onRequest: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
          if (typeof request !== "object" || request === null) return;
          listener(request as Parameters<typeof listener>[0]);
        };
        ipcRenderer.on(IpcChannels.DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(
            IpcChannels.DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL,
            wrappedListener,
          );
        };
      },
    },
    preview: {
      setForwardedShortcuts: (shortcuts) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_FORWARDED_SHORTCUTS_CHANNEL, shortcuts),
      createTab: (tabId, defaults) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CREATE_TAB_CHANNEL, {
          tabId,
          zoomFactor: defaults?.zoomFactor,
          serverTab: defaults?.serverTab,
          colorScheme: defaults?.colorScheme,
        }),
      closeTab: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_CLOSE_TAB_CHANNEL, { tabId }),
      registerWebview: (tabId, webContentsId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_REGISTER_WEBVIEW_CHANNEL, { tabId, webContentsId }),
      navigate: (tabId, url) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_NAVIGATE_CHANNEL, { tabId, url }),
      goBack: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_BACK_CHANNEL, { tabId }),
      goForward: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_FORWARD_CHANNEL, { tabId }),
      refresh: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_REFRESH_CHANNEL, { tabId }),
      stopLoading: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_STOP_LOADING_CHANNEL, { tabId }),
      zoomIn: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_IN_CHANNEL, { tabId }),
      zoomOut: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_OUT_CHANNEL, { tabId }),
      resetZoom: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_RESET_ZOOM_CHANNEL, { tabId }),
      setZoomFactor: (tabId, zoomFactor) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ZOOM_FACTOR_CHANNEL, { tabId, zoomFactor }),
      hardReload: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_HARD_RELOAD_CHANNEL, { tabId }),
      setColorScheme: (tabId, colorScheme) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_COLOR_SCHEME_CHANNEL, { tabId, colorScheme }),
      setAudioMuted: (tabId, audioMuted) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_AUDIO_MUTED_CHANNEL, { tabId, audioMuted }),
      openDevTools: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_OPEN_DEVTOOLS_CHANNEL, { tabId }),
      listBrowserImportSources: () =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_IMPORT_SOURCES_CHANNEL),
      importBrowserCookies: (input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_IMPORT_COOKIES_CHANNEL, input),
      clearCookies: (environmentId, profileId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_COOKIES_CHANNEL, { environmentId, profileId }),
      clearCache: (environmentId, profileId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_CACHE_CHANNEL, { environmentId, profileId }),
      getPreviewConfig: (environmentId, profileId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_GET_CONFIG_CHANNEL, { environmentId, profileId }),
      setAnnotationTheme: (theme) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ANNOTATION_THEME_CHANNEL, { theme }),
      setAnnotationSendEnabled: (tabId, enabled) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ANNOTATION_SEND_ENABLED_CHANNEL, {
          tabId,
          enabled,
        }),
      pickElement: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_PICK_ELEMENT_CHANNEL, { tabId }),
      cancelPickElement: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CANCEL_PICK_ELEMENT_CHANNEL, { tabId }),
      captureScreenshot: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CAPTURE_SCREENSHOT_CHANNEL, { tabId }),
      revealArtifact: (path) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_REVEAL_ARTIFACT_CHANNEL, { path }),
      copyArtifactToClipboard: (path) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_COPY_ARTIFACT_CHANNEL, { path }),
      pictureInPicture: {
        open: (tabId) =>
          ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_OPEN_CHANNEL, { tabId }),
        close: (tabId) =>
          ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CLOSE_CHANNEL, { tabId }),
      },
      recording: {
        onInput: (listener) => {
          const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
            if (typeof event !== "object" || event === null) return;
            listener(event as DesktopPreviewRecordingInputEvent);
          };
          ipcRenderer.on(IpcChannels.PREVIEW_RECORDING_INPUT_CHANNEL, wrappedListener);
          return () =>
            ipcRenderer.removeListener(
              IpcChannels.PREVIEW_RECORDING_INPUT_CHANNEL,
              wrappedListener,
            );
        },
        startScreencast: (tabId) =>
          ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_START_CHANNEL, { tabId }),
        stopScreencast: (tabId) =>
          ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_STOP_CHANNEL, { tabId }),
        save: (tabId, mimeType, data) =>
          ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_SAVE_CHANNEL, {
            tabId,
            mimeType,
            data,
          }),
        onFrame: (listener) => {
          const wrappedListener = (_event: Electron.IpcRendererEvent, frame: unknown) => {
            if (typeof frame !== "object" || frame === null) return;
            listener(frame as DesktopPreviewRecordingFrame);
          };
          ipcRenderer.on(IpcChannels.PREVIEW_RECORDING_FRAME_CHANNEL, wrappedListener);
          return () =>
            ipcRenderer.removeListener(
              IpcChannels.PREVIEW_RECORDING_FRAME_CHANNEL,
              wrappedListener,
            );
        },
      },
      onStateChange: (listener) => {
        const wrappedListener = (
          _event: Electron.IpcRendererEvent,
          tabId: unknown,
          state: unknown,
        ) => {
          if (typeof tabId !== "string" || typeof state !== "object" || state === null) return;
          listener(tabId, state as DesktopPreviewTabState);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
      },
      onPointerEvent: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, pointerEvent: unknown) => {
          if (typeof pointerEvent !== "object" || pointerEvent === null) return;
          listener(pointerEvent as DesktopPreviewPointerEvent);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
      },
      onOpenLink: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, linkEvent: unknown) => {
          if (typeof linkEvent !== "object" || linkEvent === null) return;
          listener(linkEvent as DesktopPreviewOpenLinkEvent);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_OPEN_LINK_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_OPEN_LINK_CHANNEL, wrappedListener);
      },
    },
    chatWindows: {
      open: (chat, options) =>
        ipcRenderer.invoke(IpcChannels.OPEN_CHAT_WINDOW_CHANNEL, {
          chat: { environmentId: chat.environmentId, threadId: chat.threadId },
          ...(options?.existingOnly === undefined ? {} : { existingOnly: options.existingOnly }),
        }),
      list: () => ipcRenderer.invoke(IpcChannels.LIST_CHAT_WINDOWS_CHANNEL),
      onChange: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, windows: unknown) => {
          if (Array.isArray(windows)) listener(windows as readonly DesktopChatWindow[]);
        };
        ipcRenderer.on(IpcChannels.CHAT_WINDOWS_CHANGED_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.CHAT_WINDOWS_CHANGED_CHANNEL, wrappedListener);
      },
      onOpenPath: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, path: unknown) => {
          if (typeof path === "string") listener(path);
        };
        ipcRenderer.on(IpcChannels.MAIN_WINDOW_OPEN_PATH_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.MAIN_WINDOW_OPEN_PATH_CHANNEL, wrappedListener);
      },
    },
  };
  // Absent in the bundle check, which runs this file without a real process.
  const isChatWindow = (preloadProcess.argv as string[] | undefined)?.includes(
    IpcChannels.CHAT_WINDOW_ARGUMENT,
  );
  contextBridge.exposeInMainWorld(
    "desktopBridge",
    isChatWindow
      ? chatWindowBridge(bridge, {
          openInMainWindow: (path) =>
            ipcRenderer.invoke(IpcChannels.OPEN_IN_MAIN_WINDOW_CHANNEL, path),
          getKeepOnTop: () => ipcRenderer.invoke(IpcChannels.GET_CHAT_WINDOW_KEEP_ON_TOP_CHANNEL),
          setKeepOnTop: (keepOnTop) =>
            ipcRenderer.invoke(IpcChannels.SET_CHAT_WINDOW_KEEP_ON_TOP_CHANNEL, keepOnTop),
        })
      : bridge,
  );
}

function unwrapEnsureSshEnvironmentResult(result: unknown) {
  if (
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    result.type === IpcChannels.SSH_PASSWORD_PROMPT_CANCELLED_RESULT
  ) {
    const message =
      "message" in result && typeof result.message === "string"
        ? result.message
        : "SSH authentication cancelled.";
    throw new Error(message);
  }
  return result as Awaited<ReturnType<DesktopBridge["ensureSshEnvironment"]>>;
}
