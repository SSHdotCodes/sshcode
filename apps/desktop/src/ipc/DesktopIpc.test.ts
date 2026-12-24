import type * as Electron from "electron";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "./DesktopIpc.ts";

const invokeMethod: DesktopIpc.DesktopIpcMethod<never, never> = {
  channel: "desktop.test.invoke",
  handler: () => Effect.void,
};

const syncMethod: DesktopIpc.DesktopSyncIpcMethod<never, never> = {
  channel: "desktop.test.sync",
  handler: () => Effect.void,
};

function makeIpcMain(
  overrides: Partial<DesktopIpc.DesktopIpcMain> = {},
): DesktopIpc.DesktopIpcMain {
  return {
    removeHandler: vi.fn(),
    handle: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    ...overrides,
  };
}

describe("DesktopIpc", () => {
  it.effect("preserves invoke registration context and cause", () =>
    Effect.gen(function* () {
      const cause = new Error("invoke registration failed");
      const ipcMain = makeIpcMain({
        handle: () => {
          throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const error = yield* Effect.flip(Effect.scoped(ipc.handle(invokeMethod)));

      assert.instanceOf(error, DesktopIpc.DesktopIpcRegistrationError);
      assert.strictEqual(error.handlerKind, "invoke");
      assert.strictEqual(error.channel, invokeMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.include(error.message, "invoke");
      assert.include(error.message, invokeMethod.channel);
      assert.notInclude(error.message, cause.message);
    }),
  );

  it.effect("forwards the invoke sender to the method", () =>
    Effect.gen(function* () {
      let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_channel, registered) => {
            listener = registered;
          },
        }),
      );
      const frame = { url: "t3code://app/" };
      const contents = { id: 7, mainFrame: frame, isDestroyed: () => false };
      const sender = { sender: contents, senderFrame: frame };
      yield* ipc.registerWindow(
        {
          webContents: contents as Electron.WebContents,
          isDestroyed: () => false,
        },
        { allowedOriginUrl: "t3code://app/" },
      );
      let received: DesktopIpc.DesktopIpcInvokeEvent | undefined;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle({
            channel: "desktop.test.sender",
            handler: (_raw, event) =>
              Effect.sync(() => {
                received = event;
              }),
          });
          yield* Effect.promise(async () => listener!(sender, undefined));
        }),
      );

      assert.strictEqual(received, sender);
    }),
  );

  it.effect("preserves sync unregistration context and cause in the finalizer defect", () =>
    Effect.gen(function* () {
      const cause = new Error("sync unregistration failed");
      let removeCount = 0;
      const ipcMain = makeIpcMain({
        removeAllListeners: () => {
          removeCount += 1;
          if (removeCount === 2) throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const exit = yield* Effect.exit(Effect.scoped(ipc.handleSync(syncMethod)));

      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Success") return;
      const error = Cause.squash(exit.cause);
      assert.instanceOf(error, DesktopIpc.DesktopIpcUnregistrationError);
      assert.strictEqual(error.handlerKind, "sync");
      assert.strictEqual(error.channel, syncMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }),
  );
});

it.effect(
  "denies privileged invoke, sync, and trusted checks from foreign contents, subframes, untrusted origins, and destroyed windows",
  () =>
    Effect.gen(function* () {
      let invoke: DesktopIpc.DesktopIpcHandleListener | undefined;
      let sync: DesktopIpc.DesktopIpcSyncListener | undefined;
      let calls = 0;
      let destroyed = false;
      const frame = { url: "t3code://app/chat", isDestroyed: () => false };
      const contents = { id: 1, mainFrame: frame, isDestroyed: () => false };
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_, listener) => {
            invoke = listener;
          },
          on: (_, listener) => {
            sync = listener;
          },
        }),
      );
      yield* ipc.registerWindow(
        {
          webContents: contents as Electron.WebContents,
          isDestroyed: () => destroyed,
        },
        { allowedOriginUrl: "t3code://app/" },
      );
      yield* ipc.handle({ channel: "invoke", handler: () => Effect.sync(() => ++calls) });
      yield* ipc.handleSync({ channel: "sync", handler: () => Effect.sync(() => ++calls) });
      const valid = { sender: contents, senderFrame: frame };
      assert.isTrue(ipc.isTrustedEvent(valid));
      assert.equal(yield* Effect.promise(async () => invoke!(valid, undefined)), 1);
      const validSync = { ...valid, returnValue: undefined as unknown };
      sync!(validSync);
      assert.equal(validSync.returnValue, 2);
      for (const event of [
        { sender: { id: 1 }, senderFrame: frame },
        { sender: contents, senderFrame: { url: "t3code://app/chat" } },
        { sender: contents },
      ]) {
        assert.isFalse(ipc.isTrustedEvent(event));
        yield* Effect.promise(() =>
          Promise.resolve(invoke!(event, undefined)).then(
            () => assert.fail("untrusted invoke succeeded"),
            () => {},
          ),
        );
        const syncEvent = { ...event, returnValue: undefined as unknown };
        sync!(syncEvent);
        assert.isUndefined(syncEvent.returnValue);
      }

      // Main frame navigated to an untrusted URL (including opaque-origin schemes and dev scheme).
      for (const untrustedUrl of [
        "https://evil.example/",
        "file:///etc/passwd",
        "data:text/html,hi",
        "javascript:void(0)",
        "about:blank",
        "t3code://evil/",
        "t3code-dev://app/",
      ]) {
        frame.url = untrustedUrl;
        assert.isFalse(ipc.isTrustedEvent(valid));
        yield* Effect.promise(() =>
          Promise.resolve(invoke!(valid, undefined)).then(
            () => assert.fail(`untrusted origin invoke succeeded for ${untrustedUrl}`),
            () => {},
          ),
        );
        const syncEvent = { ...valid, returnValue: undefined as unknown };
        sync!(syncEvent);
        assert.isUndefined(syncEvent.returnValue);
      }

      frame.url = "t3code://app/chat";
      destroyed = true;
      assert.isFalse(ipc.isTrustedEvent(valid));
      yield* Effect.promise(() =>
        Promise.resolve(invoke!(valid, undefined)).then(
          () => assert.fail("destroyed window invoked"),
          () => {},
        ),
      );
      assert.equal(calls, 2);
    }).pipe(Effect.scoped),
);

it.effect(
  "allows initial preload sync IPC only while the registered main frame is loading its trusted origin",
  () =>
    Effect.gen(function* () {
      let sync: DesktopIpc.DesktopIpcSyncListener | undefined;
      let loading = true;
      let pendingUrl = "t3code://app/";
      const frame = { url: "", isDestroyed: () => false };
      const contents = {
        id: 2,
        mainFrame: frame,
        isDestroyed: () => false,
        isLoadingMainFrame: () => loading,
        getURL: () => pendingUrl,
      };
      const ipc = DesktopIpc.make(
        makeIpcMain({
          on: (_, listener) => {
            sync = listener;
          },
        }),
      );
      yield* ipc.registerWindow(
        {
          webContents: contents as unknown as Electron.WebContents,
          isDestroyed: () => false,
        },
        { allowedOriginUrl: "t3code://app/" },
      );
      yield* ipc.handleSync({
        channel: "desktop:take-legacy-local-storage",
        handler: () => Effect.succeed({ theme: "dark" }),
      });

      const firstLoad = { sender: contents, senderFrame: frame, returnValue: undefined as unknown };
      sync!(firstLoad);
      assert.deepEqual(firstLoad.returnValue, { theme: "dark" });

      // Denied once loading finishes with an uncommitted empty frame URL.
      loading = false;
      const idleEmpty = { sender: contents, senderFrame: frame, returnValue: undefined as unknown };
      sync!(idleEmpty);
      assert.isUndefined(idleEmpty.returnValue);

      // Denied when loading an untrusted pending URL.
      loading = true;
      pendingUrl = "https://evil.example/";
      const untrustedPending = {
        sender: contents,
        senderFrame: frame,
        returnValue: undefined as unknown,
      };
      sync!(untrustedPending);
      assert.isUndefined(untrustedPending.returnValue);
    }).pipe(Effect.scoped),
);

it.effect(
  "lets a chat window call only what is meant for it, and nothing that is not a window",
  () =>
    Effect.gen(function* () {
      const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const ipc = DesktopIpc.make(
        makeIpcMain({ handle: (channel, listener) => void listeners.set(channel, listener) }),
      );
      const page = (id: number) => {
        const mainFrame = { url: "t3code://app/#/mac/chat", isDestroyed: () => false };
        const contents = { id, mainFrame, isDestroyed: () => false };
        return { sender: contents, senderFrame: mainFrame };
      };
      const register = (event: ReturnType<typeof page>, role?: DesktopIpc.DesktopIpcWindowRole) =>
        ipc.registerWindow(
          { webContents: event.sender as never as Electron.WebContents, isDestroyed: () => false },
          { allowedOriginUrl: "t3code://app/", ...(role === undefined ? {} : { role }) },
        );
      const main = page(1);
      const chat = page(2);
      yield* register(main);
      yield* register(chat, "chat");
      const handler = () => Effect.succeed("done");
      yield* ipc.handle({ channel: "main", handler });
      yield* ipc.handle({ channel: "any", callers: DesktopIpc.ANY_APP_WINDOW, handler });
      yield* ipc.handle({ channel: "chat", callers: DesktopIpc.CHAT_WINDOWS_ONLY, handler });

      const allowed = (event: DesktopIpc.DesktopIpcInvokeEvent) =>
        Effect.promise(async () => {
          const answered: string[] = [];
          for (const [channel, listener] of listeners) {
            try {
              await listener(event as never, undefined);
              answered.push(channel);
            } catch {
              // Refused.
            }
          }
          return answered;
        });
      assert.deepStrictEqual(yield* allowed(main), ["main", "any"]);
      assert.deepStrictEqual(yield* allowed(chat), ["any", "chat"]);

      // A preview tab or a window something else opened, even at the app's own address.
      assert.deepStrictEqual(yield* allowed(page(3)), []);
      // Another page that only shares the chat window's number.
      assert.deepStrictEqual(yield* allowed(page(2)), []);
      // A frame inside the chat window, and the window after leaving the app's address.
      const subFrame = { url: "t3code://app/#/mac/chat", isDestroyed: () => false };
      assert.deepStrictEqual(
        yield* allowed({ sender: chat.sender, senderFrame: subFrame } as never),
        [],
      );
      chat.sender.mainFrame.url = "https://example.com/";
      assert.deepStrictEqual(yield* allowed(chat), []);
    }).pipe(Effect.scoped),
);
