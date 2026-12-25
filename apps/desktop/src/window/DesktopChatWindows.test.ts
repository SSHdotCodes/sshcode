import * as NodeEvents from "node:events";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import { CHAT_WINDOWS_CHANGED_CHANNEL, MAIN_WINDOW_OPEN_PATH_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { chatWindowUrl, type ScreenArea } from "./chatWindowPlacement.ts";
import { type ChatWindowRequest, makeDesktopChatWindows } from "./DesktopChatWindows.ts";

vi.mock("electron", () => ({}));

const SCREEN: ScreenArea = { x: 0, y: 25, width: 1920, height: 1055 };
const chat = (threadId: string, environmentId = "mac") => ({ environmentId, threadId });
const saved = (threadId: string, bounds: ScreenArea, keepOnTop = false, inFront = false) => ({
  ...chat(threadId),
  bounds,
  keepOnTop,
  ...(inFront ? { inFront } : {}),
});

class FakeWindow extends NodeEvents.EventEmitter {
  destroyed = false;
  focused = false;
  alwaysOnTop = false;
  bounds: ScreenArea;
  readonly calls: string[] = [];
  readonly webContents = Object.assign(new NodeEvents.EventEmitter(), {
    send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
    isDestroyed: () => this.destroyed,
    isLoadingMainFrame: () => false,
  });
  constructor(bounds: Partial<ScreenArea> & Pick<ScreenArea, "width" | "height">) {
    super();
    this.bounds = { x: 0, y: 0, ...bounds };
  }
  isDestroyed = () => this.destroyed;
  isFocused = () => this.focused;
  isFullScreen = () => false;
  /** What it fills the screen with, while it does. */
  filled: ScreenArea | null = null;
  isMaximized = () => this.filled !== null;
  maximize() {
    this.calls.push("maximize");
    this.filled = SCREEN;
    this.growing = true;
    this.emit("resize");
    this.growing = false;
  }
  /** While it grows, macOS reports the size it grows to as its own. */
  growing = false;
  isVisible = () => true;
  minimized = false;
  isMinimized = () => this.minimized;
  getBounds = () => this.filled ?? this.bounds;
  getNormalBounds = () => (this.growing ? SCREEN : this.bounds);
  setAlwaysOnTop = (value: boolean) => void (this.alwaysOnTop = value);
  showInactive = () => void this.calls.push("showInactive");
  moveTop = () => void this.calls.push("moveTop");
  focus() {
    this.calls.push("focus");
    this.focused = true;
    this.emit("focus");
  }
  moveTo(bounds: ScreenArea) {
    this.bounds = bounds;
    this.emit("move");
  }
  /** The red button or Cmd+W. */
  close() {
    this.emit("close");
    this.destroyed = true;
    this.emit("closed");
  }
  readonly asElectron = this as unknown as Electron.BrowserWindow;
}

const makeApp = (options: {
  readonly settings?: Partial<DesktopAppSettings.DesktopSettings>;
  readonly screens?: ReadonlyArray<ScreenArea>;
  /** Windows whose page never paints. */
  readonly stuck?: ReadonlyArray<string>;
  readonly beforeShown?: (main: FakeWindow) => void;
}) =>
  Effect.gen(function* () {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const main = new FakeWindow({ ...SCREEN });
    let mainOpen = true;
    let quitting = true;
    const opened: Array<{ request: ChatWindowRequest; window: FakeWindow }> = [];
    const revealed: FakeWindow[] = [];
    const chatWindows = yield* makeDesktopChatWindows({
      create: (request, show) =>
        Effect.gen(function* () {
          const window = new FakeWindow(request.bounds);
          opened.push({ request, window });
          if (!options.stuck?.includes(request.chat.threadId))
            yield* Effect.suspend(() => {
              options.beforeShown?.(main);
              return show(window.asElectron);
            }).pipe(Effect.forkDetach);
          return window.asElectron;
        }),
      reveal: (window) => Effect.sync(() => void revealed.push(window as unknown as FakeWindow)),
      main: Effect.sync(() => (mainOpen ? Option.some(main.asElectron) : Option.none())),
      revealOrCreateMain: Effect.sync(() => {
        mainOpen = true;
        return main.asElectron;
      }),
      settings,
      quitting: () => quitting,
      screens: () => options.screens ?? [SCREEN],
      screenOf: () => SCREEN,
    });
    return {
      chatWindows,
      opened,
      revealed,
      main,
      closeMain: () => void (mainOpen = false),
      stayOpen: () => void (quitting = false),
      saved: Effect.map(settings.get, (current) => current.chatWindows),
      settle: TestClock.adjust("1 second"),
    };
  }).pipe(
    Effect.provide(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        ...options.settings,
      }),
    ),
  );

describe("chat windows", () => {
  it.effect("opens one window per chat, however often and quickly it is asked", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      const answers = yield* Effect.all(
        [
          app.chatWindows.open(chat("one")),
          app.chatWindows.open(chat("one")),
          app.chatWindows.open(chat("one", "tower")),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(answers, [true, true, true]);
      assert.deepStrictEqual(
        app.opened.map(({ request }) => request.chat),
        [chat("one"), chat("one", "tower")],
      );
      // Shown once painted, and brought forward by the second request.
      yield* app.settle;
      assert.strictEqual(
        app.revealed.filter((window) => window === app.opened[0]!.window).length,
        2,
      );
      const [first, second] = app.opened.map(({ request }) => request.bounds);
      assert.strictEqual(first!.width, 760);
      assert.strictEqual(first!.height, 860);
      assert.isAbove(second!.x!, first!.x!);
      assert.isAbove(second!.y!, first!.y!);
    }),
  );

  it.effect("only looks for an open window when asked to, and refuses names that are no chat", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      assert.isFalse(yield* app.chatWindows.open(chat("one"), { existingOnly: true }));
      assert.isFalse(yield* app.chatWindows.open(chat("")));
      assert.isFalse(yield* app.chatWindows.open(chat("x".repeat(5_000))));
      assert.lengthOf(app.opened, 0);
    }),
  );

  it.effect("remembers place, pin and chat, and forgets a window the user closes", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      yield* app.chatWindows.open(chat("two"));
      const [one, two] = app.opened.map(({ window }) => window);
      const place = { x: 300, y: 200, width: 500, height: 600 };
      one!.moveTo(place);
      const ownPage = { sender: one!.webContents as never as { id: number } };
      app.chatWindows.setKeepOnTop(ownPage, true);
      assert.isTrue(one!.alwaysOnTop);
      assert.isTrue(app.chatWindows.keepOnTop(ownPage));
      assert.isFalse(app.chatWindows.keepOnTop({ sender: app.main.webContents as never }));
      // The page moved on to a chat this one started.
      one!.webContents.emit(
        "did-navigate-in-page",
        {},
        chatWindowUrl("t3code://app/", chat("child")),
        true,
      );
      two!.close();
      yield* app.settle;
      assert.deepStrictEqual(yield* app.saved, [saved("child", place, true)]);

      one!.close();
      yield* app.settle;
      assert.deepStrictEqual(yield* app.saved, []);
      // The next window takes the size and place of the last one.
      yield* app.chatWindows.open(chat("three"));
      assert.deepStrictEqual(app.opened[2]!.request.bounds, place);
    }),
  );

  it.effect("keeps the list when the app quits, whatever closes the windows afterwards", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      yield* app.chatWindows.open(chat("two"));
      yield* app.chatWindows.flush;
      for (const { window } of app.opened) window.close();
      yield* app.settle;
      assert.deepStrictEqual(
        (yield* app.saved).map(({ threadId }) => threadId),
        ["one", "two"],
      );
    }),
  );

  it.effect("goes on saving when an update did not restart the app after all", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      yield* app.chatWindows.flush;
      yield* app.chatWindows.open(chat("two"));
      app.opened[0]!.window.close();
      yield* app.settle;
      assert.deepStrictEqual(
        (yield* app.saved).map(({ threadId }) => threadId),
        ["two"],
      );
    }),
  );

  it.effect("remembers what is closed and moved after an update failed to install", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      yield* app.chatWindows.open(chat("two"));
      yield* app.chatWindows.flush;
      app.stayOpen();
      const place = { x: 300, y: 200, width: 500, height: 600 };
      app.opened[0]!.window.close();
      app.opened[1]!.window.moveTo(place);
      yield* app.settle;
      assert.deepStrictEqual(yield* app.saved, [saved("two", place)]);
    }),
  );

  it.effect("brings windows back once, on a screen, behind the main window and unfocused", () =>
    Effect.gen(function* () {
      const near = { x: 100, y: 100, width: 700, height: 700 };
      // Was on a second screen that is gone.
      const gone = { x: 5_000, y: -900, width: 800, height: 900 };
      const app = yield* makeApp({
        settings: { chatWindows: [saved("near", near, true), saved("gone", gone)] },
      });
      yield* app.chatWindows.restore;
      yield* app.chatWindows.restore;
      assert.deepStrictEqual(
        app.opened.map(({ request }) => request.chat.threadId),
        ["near", "gone"],
      );
      const [first, second] = app.opened;
      assert.deepStrictEqual(first!.window.bounds, near);
      assert.isTrue(first!.window.alwaysOnTop);
      const { x, y, width, height } = second!.window.bounds;
      assert.deepStrictEqual([width, height], [800, 900]);
      assert.isTrue(
        x >= SCREEN.x &&
          y >= SCREEN.y &&
          x + width <= SCREEN.x + SCREEN.width &&
          y + height <= SCREEN.y + SCREEN.height,
      );
      assert.deepStrictEqual(first!.window.calls, ["showInactive"]);
      assert.deepStrictEqual(app.main.calls, ["moveTop", "moveTop"]);
      assert.lengthOf(app.revealed, 0);
    }),
  );

  it.effect("gives windows back their order and the focus, around the main window", () =>
    Effect.gen(function* () {
      const place = { x: 100, y: 100, width: 700, height: 700 };
      const app = yield* makeApp({});
      for (const id of ["behind", "middle", "front"]) yield* app.chatWindows.open(chat(id));
      const [behind, middle, front] = app.opened.map(({ window }) => window);
      for (const window of [front!, middle!, behind!]) {
        window.moveTo(place);
        window.focus();
      }
      app.chatWindows.mainFocused();
      middle!.focus();
      front!.focus();
      yield* app.chatWindows.flush;
      const chatWindows = yield* app.saved;
      assert.deepStrictEqual(chatWindows, [
        saved("behind", place),
        saved("middle", place, false, true),
        saved("front", place, false, true),
      ]);

      const next = yield* makeApp({ settings: { chatWindows } });
      next.main.focused = true;
      yield* next.chatWindows.restore;
      assert.deepStrictEqual(
        next.opened.map(({ request, window }) => [request.chat.threadId, ...window.calls]),
        [
          ["behind", "showInactive"],
          ["middle", "showInactive"],
          ["front", "showInactive", "focus"],
        ],
      );
      // Only the first one had to go behind the main window.
      assert.deepStrictEqual(next.main.calls, ["moveTop"]);
      yield* next.chatWindows.flush;
      assert.deepStrictEqual(yield* next.saved, chatWindows);
    }),
  );

  it.effect("fills the screen again, and still knows the size to go back to", () =>
    Effect.gen(function* () {
      const place = { x: 100, y: 100, width: 700, height: 700 };
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      app.opened[0]!.window.moveTo(place);
      app.opened[0]!.window.maximize();
      yield* app.settle;
      const chatWindows = yield* app.saved;
      assert.deepStrictEqual(chatWindows, [{ ...saved("one", place), maximized: true }]);

      const next = yield* makeApp({ settings: { chatWindows } });
      yield* next.chatWindows.restore;
      const { request, window } = next.opened[0]!;
      assert.deepStrictEqual(request.bounds, place);
      assert.deepStrictEqual(window.calls, ["maximize", "showInactive"]);
      yield* next.settle;
      assert.deepStrictEqual(yield* next.saved, chatWindows);

      // The next one opens at the size this one has when it does not fill the screen.
      yield* next.chatWindows.open(chat("two"));
      assert.strictEqual(next.opened[1]!.request.bounds.width, 700);
      window.filled = null;
      window.emit("resize");
      yield* next.settle;
      assert.deepInclude(yield* next.saved, saved("one", place));
    }),
  );

  it.effect("stays behind a main window the user is already working in, or left", () =>
    Effect.gen(function* () {
      const place = { x: 100, y: 100, width: 700, height: 700 };
      const chatWindows = [saved("front", place, false, true)];
      const typing = yield* makeApp({
        settings: { chatWindows },
        beforeShown: (main) => main.webContents.emit("input-event", {}, { type: "keyDown" }),
      });
      typing.main.focused = true;
      yield* typing.chatWindows.restore;
      assert.deepStrictEqual(typing.opened[0]!.window.calls, ["showInactive"]);
      assert.deepStrictEqual(typing.main.calls, ["moveTop"]);
      assert.strictEqual(typing.main.webContents.listenerCount("input-event"), 0);

      // Another app has the focus by now: nothing takes it back.
      const away = yield* makeApp({ settings: { chatWindows } });
      yield* away.chatWindows.restore;
      assert.deepStrictEqual(away.opened[0]!.window.calls, ["showInactive"]);
    }),
  );

  it.effect("knows whether the user was in a chat window last", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      assert.isFalse(yield* app.chatWindows.revealLastUsed);
      yield* app.chatWindows.open(chat("one"));
      yield* app.chatWindows.open(chat("two"));
      yield* app.settle;
      const [one, two] = app.opened.map(({ window }) => window);
      two!.focus();
      one!.focus();
      app.revealed.length = 0;
      assert.isTrue(yield* app.chatWindows.revealLastUsed);
      assert.deepStrictEqual(app.revealed, [one!]);
      // The Dock icon is the way back to a main window the user closed.
      app.chatWindows.mainPutAway(true);
      assert.isFalse(yield* app.chatWindows.revealLastUsed);
      app.chatWindows.mainPutAway(false);
      assert.isTrue(yield* app.chatWindows.revealLastUsed);
      one!.minimized = true;
      assert.isFalse(yield* app.chatWindows.revealLastUsed);
      one!.close();
      app.chatWindows.mainFocused();
      assert.isFalse(yield* app.chatWindows.revealLastUsed);
    }),
  );

  it.effect("loses no window when the app quits while they are still coming back", () =>
    Effect.gen(function* () {
      const bounds = { x: 100, y: 100, width: 700, height: 700 };
      const app = yield* makeApp({
        settings: { chatWindows: ["one", "two", "three"].map((id) => saved(id, bounds)) },
        stuck: ["one"],
      });
      const restoring = yield* Effect.forkChild(app.chatWindows.restore);
      yield* Effect.yieldNow;
      yield* app.chatWindows.flush;
      assert.deepStrictEqual(
        (yield* app.saved).map(({ threadId }) => threadId),
        ["one", "two", "three"],
      );
      // A page that never paints holds the others up for a moment only.
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(restoring);
      assert.lengthOf(app.opened, 3);
    }),
  );

  it.effect("tells the main window's page about open windows, and nobody else", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      yield* app.chatWindows.open(chat("one"));
      const window = app.opened[0]!.window;
      const stranger = { sender: window.webContents as never as { id: number } };
      assert.deepStrictEqual(yield* app.chatWindows.listFor(stranger), []);
      assert.strictEqual(window.webContents.send.mock.calls.length, 0);

      const mainPage = { sender: app.main.webContents as never as { id: number } };
      assert.deepStrictEqual(yield* app.chatWindows.listFor(mainPage), [
        { ...chat("one"), focused: false },
      ]);
      window.focused = true;
      window.emit("focus");
      window.close();
      assert.deepStrictEqual(app.main.webContents.send.mock.calls, [
        [CHAT_WINDOWS_CHANGED_CHANNEL, [{ ...chat("one"), focused: true }]],
        [CHAT_WINDOWS_CHANGED_CHANNEL, []],
      ]);
    }),
  );

  it.effect("hands a page to the main window, also when that one has to start first", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({});
      const mainPage = { sender: app.main.webContents as never as { id: number } };
      const sent = () =>
        app.main.webContents.send.mock.calls.filter(
          ([channel]) => channel === MAIN_WINDOW_OPEN_PATH_CHANNEL,
        );
      app.closeMain();
      yield* app.chatWindows.openInMain("https://example.com/");
      yield* app.chatWindows.openInMain("/settings/general");
      assert.deepStrictEqual(sent(), []);
      yield* app.chatWindows.listFor(mainPage);
      assert.deepStrictEqual(sent(), [[MAIN_WINDOW_OPEN_PATH_CHANNEL, "/settings/general"]]);
      yield* app.chatWindows.openInMain("/usage");
      yield* app.chatWindows.listFor(mainPage);
      assert.deepStrictEqual(sent().slice(1), [[MAIN_WINDOW_OPEN_PATH_CHANNEL, "/usage"]]);
    }),
  );
});
