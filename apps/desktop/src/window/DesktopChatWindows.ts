import type { DesktopChatRef, DesktopChatWindow } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type * as Electron from "electron";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import type * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { CHAT_WINDOWS_CHANGED_CHANNEL, MAIN_WINDOW_OPEN_PATH_CHANNEL } from "../ipc/channels.ts";
import type * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  chatFromWindowUrl,
  isChatRef,
  isInAppPath,
  placeNewChatWindow,
  restoreChatWindowBounds,
  sameChat,
  type ScreenArea,
} from "./chatWindowPlacement.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-chat-windows");

const PERSIST_DEBOUNCE_MS = 500;
/** Longest wait for one reopened window to paint before the next one starts. */
const REOPEN_WAIT_MS = 5_000;

export interface ChatWindowRequest {
  readonly chat: DesktopChatRef;
  readonly bounds: Partial<ScreenArea> & Pick<ScreenArea, "width" | "height">;
  readonly keepOnTop: boolean;
}

/** Chats in windows of their own: one window per chat, remembered until the user closes it. */
export interface DesktopChatWindows<E> {
  /** Opens a chat's window or brings the one it has forward; says whether one shows it now. */
  readonly open: (
    chat: DesktopChatRef,
    options?: { readonly existingOnly?: boolean },
  ) => Effect.Effect<boolean, E>;
  /** Brings back the windows open at the last quit, once per run, in the order they had. */
  readonly restore: Effect.Effect<void>;
  /** The main window got the focus, so it stands in front of every chat window. */
  readonly mainFocused: () => void;
  /** The user closed the main window, which stays hidden, or it is shown again. */
  readonly mainPutAway: (away: boolean) => void;
  /**
   * Brings the chat window the user was in last forward; false when that was the main window, or
   * when that one is closed and nothing else would open it again.
   */
  readonly revealLastUsed: Effect.Effect<boolean>;
  /** The open windows, asked by the main window's page, which hears of every change from then on. */
  readonly listFor: (
    event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
  ) => Effect.Effect<ReadonlyArray<DesktopChatWindow>>;
  /** Shows an in-app path in the main window, opening that window first when it is closed. */
  readonly openInMain: (path: string) => Effect.Effect<void, E>;
  readonly keepOnTop: (event: DesktopIpc.DesktopIpcInvokeEvent | undefined) => boolean;
  readonly setKeepOnTop: (
    event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
    keepOnTop: boolean,
  ) => void;
  /** Saves the list as it stands. Windows that close after this do so because the app quits. */
  readonly flush: Effect.Effect<void>;
}

interface OpenWindow {
  readonly window: Electron.BrowserWindow;
  chat: DesktopChatRef;
  bounds: DesktopAppSettings.ChatWindowBounds;
  keepOnTop: boolean;
  /** Fills the screen; `bounds` are the ones it goes back to. */
  maximized: boolean;
  /** Used after the main window was, so it stands in front of it. */
  inFront: boolean;
  /** Has moved since `bounds` and `maximized` were read. */
  moved: boolean;
}

/** What in the main window says that the user is busy there. */
const USER_INPUT = new Set(["mouseDown", "rawKeyDown", "keyDown"]);

/** Where a window stands, or goes back to once it no longer fills the screen. */
function normalBounds(window: Electron.BrowserWindow): DesktopAppSettings.ChatWindowBounds {
  const { x, y, width, height } =
    window.isFullScreen() || window.isMaximized() ? window.getNormalBounds() : window.getBounds();
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export const makeDesktopChatWindows = <E, R>(input: {
  /** Creates the window hidden and loads the chat; shows it with `show` once it has painted. */
  readonly create: (
    request: ChatWindowRequest,
    show: (window: Electron.BrowserWindow) => Effect.Effect<void>,
  ) => Effect.Effect<Electron.BrowserWindow, E, R>;
  readonly reveal: (window: Electron.BrowserWindow) => Effect.Effect<void>;
  readonly main: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
  readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, E, R>;
  readonly settings: DesktopAppSettings.DesktopAppSettings["Service"];
  /** Whether the app is on its way out. An update that fails to install calls that off again. */
  readonly quitting: () => boolean;
  /** The usable area of every screen, the main one first. */
  readonly screens: () => ReadonlyArray<ScreenArea>;
  /** The usable area of the screen this window is on. */
  readonly screenOf: (window: Electron.BrowserWindow) => ScreenArea | null;
}): Effect.Effect<DesktopChatWindows<E>, never, R> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const runFork = Effect.runForkWith(context);
    // Two quick requests for one chat must end in one window.
    const lock = yield* Semaphore.make(1);
    /** From the one used longest ago to the last one: the order they stand in, front last. */
    const windows: OpenWindow[] = [];
    let lastBounds: DesktopAppSettings.ChatWindowBounds | undefined;
    /** Windows of the last run that are not back yet. */
    let toRestore: DesktopAppSettings.SavedChatWindow[] | undefined;
    let restored = false;
    /** Saved for a quit: from then on, closing a window says nothing about what the user wants. */
    let flushed = false;
    let persistFiber: Fiber.Fiber<void> | undefined;
    /** The main window's page once it asked for the list: it hears changes and paths to show. */
    let mainPage: Electron.WebContents | null = null;
    let waitingPath: string | null = null;
    let mainIsAway = false;

    /**
     * Reads where a window stands. While it still moves, macOS calls the size it is growing to its
     * own one, so this waits until the place is needed.
     */
    const settle = (entry: OpenWindow) => {
      const { window } = entry;
      if (!entry.moved || window.isDestroyed()) return;
      entry.moved = false;
      entry.bounds = normalBounds(window);
      // A fullscreen window says nothing about what it was before.
      if (!window.isFullScreen()) entry.maximized = window.isMaximized();
      lastBounds = entry.bounds;
    };

    const save = Effect.gen(function* () {
      windows.forEach(settle);
      const saved = yield* input.settings.get;
      const open = windows.map(({ chat, bounds, keepOnTop, maximized, inFront }) => ({
        ...chat,
        bounds,
        keepOnTop,
        ...(maximized ? { maximized } : {}),
        ...(inFront ? { inFront } : {}),
      }));
      toRestore ??= [...saved.chatWindows];
      const waiting = toRestore.filter((chat) => !open.some((window) => sameChat(window, chat)));
      yield* input.settings.setChatWindows(
        [...open, ...waiting],
        lastBounds ?? saved.lastChatWindowBounds,
      );
    }).pipe(
      Effect.catch((error) =>
        logWarning("could not save the open chat windows", { message: error.message }),
      ),
    );
    const saveSoon = () => {
      if (flushed && input.quitting()) return;
      flushed = false;
      const pending = persistFiber;
      persistFiber = runFork(
        (pending === undefined ? Effect.void : Fiber.interrupt(pending)).pipe(
          Effect.andThen(Effect.sleep(PERSIST_DEBOUNCE_MS)),
          Effect.andThen(save),
        ),
      );
    };

    const list = (): ReadonlyArray<DesktopChatWindow> =>
      windows.map(({ window, chat }) => ({
        ...chat,
        focused: !window.isDestroyed() && window.isFocused(),
      }));
    const announce = () => {
      if (mainPage !== null && !mainPage.isDestroyed())
        mainPage.send(CHAT_WINDOWS_CHANGED_CHANNEL, list());
    };
    const fromEvent = (event: DesktopIpc.DesktopIpcInvokeEvent | undefined) =>
      windows.find(
        (entry) => !entry.window.isDestroyed() && entry.window.webContents === event?.sender,
      );

    const track = (entry: OpenWindow) => {
      const { window } = entry;
      const contents = window.webContents;
      windows.push(entry);
      const moved = () => {
        entry.moved = true;
        saveSoon();
      };
      window.on("move", moved);
      window.on("resize", moved);
      window.on("close", () => settle(entry));
      window.on("focus", () => {
        const index = windows.indexOf(entry);
        if (index === -1) return;
        windows.splice(index, 1);
        windows.push(entry);
        entry.inFront = true;
        announce();
      });
      window.on("blur", announce);
      // The page moves between chats on its own (a subagent, then back to its lead). Its address
      // is the only thing trusted to say which chat it shows.
      contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
        const chat = isMainFrame ? chatFromWindowUrl(url) : null;
        if (chat === null || sameChat(chat, entry.chat)) return;
        entry.chat = chat;
        announce();
        saveSoon();
      });
      // Cmd+W and the red button end up here, and so does the page when its chat is gone.
      window.on("closed", () => {
        const index = windows.indexOf(entry);
        if (index !== -1) windows.splice(index, 1);
        lastBounds = entry.bounds;
        saveSoon();
        announce();
      });
      announce();
    };

    const create = (
      request: ChatWindowRequest,
      show: (window: Electron.BrowserWindow) => Effect.Effect<void>,
      place = { maximized: false, inFront: false },
    ) =>
      input.create(request, show).pipe(
        Effect.tap((window) =>
          Effect.sync(() => {
            if (request.keepOnTop) window.setAlwaysOnTop(true);
            track({
              window,
              chat: request.chat,
              keepOnTop: request.keepOnTop,
              maximized: place.maximized,
              inFront: place.inFront,
              bounds: normalBounds(window),
              moved: false,
            });
            saveSoon();
          }),
        ),
        Effect.provide(context),
      );

    const open: DesktopChatWindows<E>["open"] = (chat, options) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            if (!isChatRef(chat)) return false;
            const existing = windows.find(
              (entry) => !entry.window.isDestroyed() && sameChat(entry.chat, chat),
            );
            if (existing !== undefined) {
              yield* input.reveal(existing.window);
              return true;
            }
            if (options?.existingOnly === true) return false;
            flushed = false;
            windows.forEach(settle);
            const main = yield* input.main;
            const last = lastBounds ?? (yield* input.settings.get).lastChatWindowBounds;
            const bounds = placeNewChatWindow({
              last,
              home: Option.isSome(main) ? input.screenOf(main.value) : null,
              screens: input.screens(),
              occupied: windows.map((entry) => entry.bounds),
            });
            yield* create(
              {
                chat: { environmentId: chat.environmentId, threadId: chat.threadId },
                bounds,
                keepOnTop: false,
              },
              input.reveal,
            );
            yield* logInfo("chat window opened", { open: windows.length });
            return true;
          }),
        )
        .pipe(Effect.withSpan("desktop.chatWindows.open"));

    /**
     * Shows a window that came back by itself, where it stood: behind the main window, or in front
     * of it. The one that had the focus gets it back. Nothing gets in the way of a user who has
     * started in the main window meanwhile.
     */
    const showAgain = (
      window: Electron.BrowserWindow,
      place: {
        readonly maximized: boolean;
        readonly inFront: boolean;
        readonly focus: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const main = Option.getOrNull(yield* input.main);
        if (window.isDestroyed()) return;
        const mainHadFocus = main?.isFocused() ?? false;
        if (place.maximized) window.maximize();
        window.showInactive();
        const entry = windows.find((candidate) => candidate.window === window);
        if (entry !== undefined) entry.inFront = place.inFront;
        if (main === null || !main.isVisible() || main.isMinimized()) return;
        if (!place.inFront) main.moveTop();
        else if (place.focus && mainHadFocus) window.focus();
      });

    /** Whether the user has typed or clicked in the main window since this was called. */
    const watchMain = Effect.map(input.main, (main) => {
      let busy = false;
      const contents = Option.isSome(main) ? main.value.webContents : null;
      const listener = (_event: unknown, event: Electron.InputEvent) => {
        if (USER_INPUT.has(event.type)) busy = true;
      };
      contents?.on("input-event", listener);
      return {
        busy: () => busy,
        stop: () => {
          if (contents !== null && !contents.isDestroyed()) contents.off("input-event", listener);
        },
      };
    });

    return {
      open,
      restore: Effect.gen(function* () {
        if (restored) return;
        restored = true;
        toRestore ??= [...(yield* input.settings.get).chatWindows];
        if (toRestore.length === 0) return;
        const user = yield* watchMain;
        while (toRestore.length > 0) {
          const saved = toRestore[0]!;
          const chat = { environmentId: saved.environmentId, threadId: saved.threadId };
          const { bounds, keepOnTop, maximized = false, inFront = false } = saved;
          const focus = toRestore.length === 1;
          yield* lock
            .withPermits(1)(
              Effect.gen(function* () {
                if (!isChatRef(chat) || windows.some((entry) => sameChat(entry.chat, chat))) return;
                // One page starts at a time, so many windows do not slow down the main one.
                const shown = yield* Deferred.make<void>();
                yield* create(
                  { chat, bounds: restoreChatWindowBounds(bounds, input.screens()), keepOnTop },
                  (window) =>
                    showAgain(window, {
                      maximized,
                      inFront: inFront && !user.busy(),
                      focus,
                    }).pipe(Effect.ensuring(Deferred.succeed(shown, undefined))),
                  { maximized, inFront },
                );
                yield* Deferred.await(shown).pipe(Effect.timeoutOption(REOPEN_WAIT_MS));
              }),
            )
            .pipe(
              Effect.catchCause((cause) => logWarning("could not reopen a chat window", { cause })),
            );
          toRestore.shift();
        }
        user.stop();
      }).pipe(Effect.withSpan("desktop.chatWindows.restore")),
      mainFocused: () => {
        for (const entry of windows) entry.inFront = false;
      },
      mainPutAway: (away) => {
        mainIsAway = away;
      },
      revealLastUsed: Effect.gen(function* () {
        if (mainIsAway) return false;
        const last = windows.at(-1);
        if (last === undefined || !last.inFront || last.window.isMinimized()) return false;
        yield* input.reveal(last.window);
        return true;
      }).pipe(Effect.withSpan("desktop.chatWindows.revealLastUsed")),
      listFor: (event) =>
        Effect.map(input.main, (main) => {
          if (Option.isNone(main) || main.value.webContents !== event?.sender) return [];
          mainPage = main.value.webContents;
          const path = waitingPath;
          waitingPath = null;
          if (path !== null) mainPage.send(MAIN_WINDOW_OPEN_PATH_CHANNEL, path);
          return list();
        }),
      openInMain: (path) =>
        Effect.gen(function* () {
          if (!isInAppPath(path)) return;
          waitingPath = path;
          const main = yield* input.revealOrCreateMain;
          // A main window that is still starting asks for the list when it is ready, and gets it.
          if (mainPage !== main.webContents || main.webContents.isLoadingMainFrame()) return;
          waitingPath = null;
          mainPage.send(MAIN_WINDOW_OPEN_PATH_CHANNEL, path);
        }).pipe(Effect.provide(context), Effect.withSpan("desktop.chatWindows.openInMain")),
      keepOnTop: (event) => fromEvent(event)?.keepOnTop ?? false,
      setKeepOnTop: (event, keepOnTop) => {
        const entry = fromEvent(event);
        if (entry === undefined || entry.keepOnTop === keepOnTop) return;
        entry.window.setAlwaysOnTop(keepOnTop);
        entry.keepOnTop = keepOnTop;
        saveSoon();
      },
      flush: Effect.gen(function* () {
        const pending = persistFiber;
        persistFiber = undefined;
        flushed = true;
        if (pending !== undefined) yield* Fiber.interrupt(pending);
        // Nothing opened and nothing to forget: leave the settings file alone.
        if (windows.length > 0 || lastBounds !== undefined) yield* save;
      }).pipe(Effect.withSpan("desktop.chatWindows.flush")),
    };
  });
