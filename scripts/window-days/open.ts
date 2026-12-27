/// <reference lib="dom" />
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Replace Electron's IPC relay in the window sandbox.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import type { Page } from "playwright-core";

declare global {
  interface Window {
    activateChat: (request: string) => Promise<string>;
    activationReady: boolean;
  }
}

/** Both ends are real: the CLI writes the request, and the production renderer picks
 * the chat. Replace only the desktop relay, on a socket inside the disposable home. */
export async function openFromTerminal(page: Page, home: string, id: string, scoped: boolean) {
  const base = NodePath.join(home, "base");
  const { directory, address } = resolveDesktopAppControlAddress({
    stateDir: NodePath.join(base, "userdata"),
    platform: HostProcess.Platform.defaultValue(),
    tempDir: home,
    userId: process.getuid?.(),
    joinPath: NodePath.join,
  });
  if (directory) NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const reconnect = page.waitForEvent(
    "websocket",
    (socket) => new URL(socket.url()).pathname === "/ws",
  );
  await page.evaluate(() => {
    let receive: (request: unknown) => void;
    let answer: (response: string) => void;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        onMenuAction: () => () => {},
        getLocalEnvironmentBootstraps: () => [],
        appActivation: {
          onRequest(callback: typeof receive) {
            receive = callback;
            return () => {};
          },
          async setReady(ready: boolean) {
            window.activationReady = ready;
          },
          async complete(response: unknown) {
            answer(JSON.stringify(response));
          },
        },
      },
    });
    window.activateChat = (request) =>
      new Promise((resolve) => {
        answer = resolve;
        receive(JSON.parse(request));
      });
    // Subscribe on the next connection, after the web app has booted normally.
    window.day.disconnect();
  });
  await reconnect;
  await page.waitForFunction(() => window.activationReady, null, { timeout: 15000 });
  const relay = NodeNet.createServer((socket) => {
    let data = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      data += chunk;
      if (!data.includes("\n")) return;
      void page
        .evaluate((request) => window.activateChat(request), data)
        .then(
          (reply) => socket.end(reply + "\n"),
          () => socket.destroy(),
        );
    });
  });
  relay.listen(address);
  await NodeEvents.EventEmitter.once(relay, "listening");
  try {
    const computer = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-2)!);
    // Seeded project 0's newest chat is chat-0. The big pinned chat was updated later.
    for (const [input, target] of [
      [".", "chat-0"],
      [id, id],
    ] as const) {
      const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        [
          NodePath.resolve(import.meta.dirname, "../../apps/server/src/bin.ts"),
          "open",
          input,
          ...(scoped && input === id ? ["--computer", computer] : []),
          "--base-dir",
          base,
        ],
        {
          cwd: NodePath.join(home, "projects/project-0"),
          env: { HOME: home, PATH: process.env.PATH, TMPDIR: home },
          timeout: 25000,
        },
      );
      if (!stdout.includes(`Opened chat ${target} in SSHCode.`)) throw new Error(stdout);
      await page.waitForURL((url) => url.pathname.endsWith("/" + target));
      await page
        .locator(`[data-thread-item$=":${target}"] [aria-current][data-sidebar-thread-row]`)
        .first()
        .waitFor();
    }
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await page.evaluate(() => Reflect.deleteProperty(window, "desktopBridge"));
  }
}
