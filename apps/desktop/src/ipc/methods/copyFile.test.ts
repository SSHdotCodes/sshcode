// @effect-diagnostics nodeBuiltinImport:off -- Uses temp files and a fake clipboard list.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { CopiedFiles } from "./copiedFiles.ts";
import { copyFileIpcMethods } from "./copyFile.ts";

const makeDirectory = useTempDirs();

function makeIpc() {
  const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const ipc = DesktopIpc.make({
    removeHandler: vi.fn(),
    handle: (channel, listener) => void listeners.set(channel, listener),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
  });
  return { ipc, listeners };
}

function makeWindowEvent(id: number, url = "t3code://app/") {
  const mainFrame = { url, isDestroyed: () => false };
  const contents = { id, mainFrame, isDestroyed: () => false };
  return { sender: contents, senderFrame: mainFrame };
}

it.effect("allows only registered main and chat windows to invoke copyFile IPC channels", () =>
  Effect.gen(function* () {
    const dir = makeDirectory("sshcode-copy-ipc-");
    const file = NodePath.join(dir, "report.txt");
    yield* Effect.promise(() => NodeFSP.writeFile(file, "hello"));
    const clipboard: string[] = [];
    const copies = new CopiedFiles(async (copied) => void clipboard.push(copied), dir);
    const { ipc, listeners } = makeIpc();
    const main = makeWindowEvent(1);
    const chat = makeWindowEvent(2, "t3code://app/#/mac/chat");
    yield* ipc.registerWindow(
      { webContents: main.sender as never as Electron.WebContents, isDestroyed: () => false },
      { allowedOriginUrl: "t3code://app/", role: "main" },
    );
    yield* ipc.registerWindow(
      { webContents: chat.sender as never as Electron.WebContents, isDestroyed: () => false },
      { allowedOriginUrl: "t3code://app/", role: "chat" },
    );
    for (const method of copyFileIpcMethods(copies)) yield* ipc.handle(method);

    const untrustedEvents = [
      // Unregistered webview / browser preview tab
      makeWindowEvent(3, "https://example.com/"),
      // Unregistered window even at the app's own URL
      makeWindowEvent(4, "t3code://app/"),
      // Sandboxed HTML preview subframe inside main window
      {
        sender: main.sender,
        senderFrame: { url: "about:srcdoc", isDestroyed: () => false },
      },
      // Subframe inside chat window
      {
        sender: chat.sender,
        senderFrame: { url: "t3code://app/", isDestroyed: () => false },
      },
    ];

    const invokeAll = (event: DesktopIpc.DesktopIpcInvokeEvent) =>
      Effect.promise(async () => {
        const succeeded: string[] = [];
        for (const [channel, payload] of [
          [Channels.DROPPED_FILE_EXECUTE_BITS_CHANNEL, file],
          [Channels.COPY_ORIGINAL_FILE_CHANNEL, file],
          [Channels.START_FILE_COPY_CHANNEL, undefined],
          [Channels.WRITE_FILE_COPY_CHANNEL, { token: "t", bytes: new Uint8Array([1]) }],
          [Channels.FINISH_FILE_COPY_CHANNEL, { token: "t", name: "a.txt" }],
          [Channels.DROP_FILE_COPY_CHANNEL, "t"],
        ] as const) {
          try {
            await listeners.get(channel)!(event, payload);
            succeeded.push(channel);
          } catch {
            // Refused.
          }
        }
        return succeeded;
      });

    for (const bad of untrustedEvents) {
      assert.deepStrictEqual(yield* invokeAll(bad), []);
    }
    assert.deepStrictEqual(clipboard, []);

    if ((yield* HostProcess.Platform) !== "win32") {
      yield* Effect.promise(() => NodeFSP.chmod(file, 0o750));
      assert.strictEqual(
        yield* Effect.promise(async () =>
          listeners.get(Channels.DROPPED_FILE_EXECUTE_BITS_CHANNEL)!(main, file),
        ),
        0o110,
      );
    }

    // Registered main and chat windows succeed.
    assert.strictEqual(
      yield* Effect.promise(async () =>
        listeners.get(Channels.COPY_ORIGINAL_FILE_CHANNEL)!(main, file),
      ),
      true,
    );
    assert.strictEqual(
      yield* Effect.promise(async () =>
        listeners.get(Channels.COPY_ORIGINAL_FILE_CHANNEL)!(chat, file),
      ),
      true,
    );
    assert.deepStrictEqual(clipboard, [file, file]);

    // Navigated main frame is immediately denied.
    main.senderFrame.url = "https://evil.example/";
    assert.deepStrictEqual(yield* invokeAll(main), []);
  }).pipe(Effect.scoped),
);

it.effect("refuses COPY_ORIGINAL_FILE_CHANNEL when the local server is turned off", () =>
  Effect.gen(function* () {
    const dir = makeDirectory("sshcode-copy-ipc-off-");
    const file = NodePath.join(dir, "secret.txt");
    yield* Effect.promise(() => NodeFSP.writeFile(file, "secret"));
    const clipboard: string[] = [];
    const copies = new CopiedFiles(async (copied) => void clipboard.push(copied), dir);
    const { ipc, listeners } = makeIpc();
    const main = makeWindowEvent(1);
    yield* ipc.registerWindow(
      { webContents: main.sender as never as Electron.WebContents, isDestroyed: () => false },
      { allowedOriginUrl: "t3code://app/", role: "main" },
    );
    for (const method of copyFileIpcMethods(copies, () => Effect.succeed(false))) {
      yield* ipc.handle(method);
    }

    const copied = yield* Effect.promise(async () =>
      listeners.get(Channels.COPY_ORIGINAL_FILE_CHANNEL)!(main, file),
    );
    assert.strictEqual(copied, false);
    assert.deepStrictEqual(clipboard, []);
  }).pipe(Effect.scoped),
);
