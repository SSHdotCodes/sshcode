// @effect-diagnostics nodeBuiltinImport:off - Exercises the real inherited descriptor lifecycle in a subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import { relayPathMatches } from "./DesktopBrowserChannel.ts";

it("opens the CDP relay only for its exact secret path", () => {
  const secret = "test-relay-secret-0001".padEnd(32, "0");
  expect(relayPathMatches(`/${secret}`, secret)).toBe(true);
  expect(relayPathMatches(`/${secret}?x=1`, secret)).toBe(true);
  for (const url of [
    "/",
    "",
    `/${secret}x`,
    `/${secret.slice(0, -1)}`,
    `/x/${secret}`,
    `${secret}`,
  ]) {
    expect(relayPathMatches(url, secret)).toBe(false);
  }
});

it("receives desktop messages and exits while the parent keeps both input pipes open", async () => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(new URL("./testing/DesktopPipeLifecycle.fixture.ts", import.meta.url))],
    { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] },
  );
  // A failed exit must not leave a test process running. This never fires on success.
  // @effect-diagnostics-next-line globalTimers:off -- Bounds the native subprocess on failure; success waits for process exit.
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 8_000);
  let output = "";
  let errors = "";
  let verified = false;
  child.stderr?.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const write = (fd: number, value: Record<string, unknown>) => {
    const stream = child.stdio[fd];
    if (!stream || !("write" in stream)) throw new Error(`Missing pipe ${fd}`);
    stream.write(`${JSON.stringify(value)}\n`);
  };
  const key = { threadId: "thread-1", tabId: "tab-1" };
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    let end: number;
    while ((end = output.indexOf("\n")) >= 0) {
      const line = output.slice(0, end);
      output = output.slice(end + 1);
      if (line === "ready") {
        write(3, { type: "attached", ...key });
        write(5, { version: 1, type: "desktopTelemetryHello", electronPid: process.pid });
      } else if (line === "attached") {
        write(3, { type: "detached", ...key });
      } else if (line === "mounts") {
        write(3, { type: "mounting", ...key, tabId: "slow" });
        // @effect-diagnostics-next-line globalTimers:off -- Longer than a tab nobody mounts is waited for.
        setTimeout(() => write(3, { type: "attached", ...key, tabId: "slow" }), 2_000);
      } else if (line === "verified") {
        verified = true;
      }
    }
  });
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    expect(errors).not.toContain("Error");
    expect(verified).toBe(true);
    expect(result).toEqual({ code: 0, signal: null });
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const stream of child.stdio) stream?.destroy();
  }
});

it("does not release a tab's new connection when its old one closes late", () =>
  Effect.gen(function* () {
    // Windows has no named pipes to stand in for the desktop's descriptors.
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-channel-" });
    const { O_NONBLOCK, O_RDWR } = NodeFS.constants;
    const pipe = (name: string) => {
      const path = `${directory}/${name}`;
      NodeChildProcess.execFileSync("mkfifo", [path]);
      return () => NodeFS.openSync(path, O_RDWR | O_NONBLOCK);
    };
    const [events, commands] = [pipe("events"), pipe("commands")];
    const [eventFd, commandFd] = [events(), commands()];
    const lines = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeNet.Socket({ fd: commands(), readable: true, writable: false })),
      (socket) =>
        Effect.sync(() => {
          socket.destroy();
          NodeFS.closeSync(eventFd);
          NodeFS.closeSync(commandFd);
        }),
    ).pipe(Effect.map((input) => NodeReadline.createInterface({ input })[Symbol.asyncIterator]()));
    const nextCommand = Effect.promise(async () => {
      const { value: line = "{}" } = await lines.next();
      const { type, message } = JSON.parse(line) as Record<string, string>;
      return message ?? type;
    });
    const base = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(directory, directory)),
    );
    const channel = yield* Layer.build(
      DesktopBrowserChannel.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerConfig.ServerConfig, {
            ...base,
            desktopBrowserFd: events(),
            desktopBrowserControlFd: commandFd,
          }),
        ),
      ),
    ).pipe(Effect.map((built) => Context.get(built, DesktopBrowserChannel.DesktopBrowserChannel)));
    const key = { threadId: "thread-1", tabId: "tab-1" };
    NodeFS.writeSync(eventFd, `${JSON.stringify({ type: "attached", ...key })}\n`);
    expect(yield* channel.awaitAttached(key, "5 seconds")).toBe(true);
    const fresh = { ...key, tabId: "new-tab" };
    NodeFS.writeSync(
      eventFd,
      `${JSON.stringify({ type: "attached", ...fresh, awaitingNavigation: true })}\n`,
    );
    expect(yield* channel.awaitAttached(fresh, "5 seconds")).toBe("navigate");

    const oldScope = yield* Scope.make();
    yield* channel.endpoint(key).pipe(Scope.provide(oldScope));
    const socket = new WebSocket(yield* channel.endpoint(key));
    yield* Effect.promise(() => new Promise((resolve) => socket.addEventListener("open", resolve)));
    socket.send("first");
    const seen = [yield* nextCommand];
    if (seen[0] === "release") seen.push(yield* nextCommand);
    yield* Scope.close(oldScope, Exit.void);
    socket.send("second");
    seen.push(yield* nextCommand);
    socket.close();
    expect(seen).toEqual(["release", "first", "second"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));
