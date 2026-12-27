// @effect-diagnostics nodeBuiltinImport:off -- This adapter test binds a real local socket or Windows named pipe and verifies its cleanup.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ProjectId,
  ThreadId,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
} from "@t3tools/contracts";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import { startDesktopAppControlServer } from "./DesktopAppActivation.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const app = new NodeEvents.EventEmitter();
const appLayer = Layer.mock(ElectronApp.ElectronApp)({
  on: (event, listener) =>
    Effect.acquireRelease(
      Effect.sync(() => app.on(event, listener)),
      () => Effect.sync(() => app.removeListener(event, listener)),
    ).pipe(Effect.asVoid),
});

function activationLayer(stateDir: string, platform: NodeJS.Platform, webContents?: object) {
  return DesktopAppActivation.layer.pipe(
    Layer.provide(appLayer),
    Layer.provide(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        stateDir,
        platform,
        isDevelopment: false,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.provide(
      Layer.succeed(DesktopWindow.DesktopWindow, {
        activate: Effect.void,
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ElectronWindow.ElectronWindow, {
        main: webContents
          ? Effect.succeedSome({ webContents } as unknown as Electron.BrowserWindow)
          : Effect.succeedNone,
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
    ),
    Layer.provide(NodeServices.layer),
  );
}

const openServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

function makeTarget(stateDir: string, platform: NodeJS.Platform, userId: number | undefined) {
  return resolveDesktopAppControlAddress({
    stateDir,
    platform,
    tempDir: NodeOS.tmpdir(),
    userId,
    joinPath: NodePath.join,
  });
}

function request(requestId: string, platform: NodeJS.Platform): DesktopAppActivationRequest {
  return {
    version: 1,
    requestId,
    type: "open-workspace",
    workspaceRoot: NodePath.join(NodeOS.tmpdir(), "project"),
    platform: platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux",
  };
}

function startOkServer(target: ReturnType<typeof makeTarget>, userId: number | undefined) {
  return startDesktopAppControlServer({
    ...target,
    userId,
    handle: async (input) => ({
      version: 1,
      requestId: input.requestId,
      ok: true,
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    }),
    cancel: () => undefined,
    onReclaimError: () => undefined,
  }).then((server) => {
    openServers.push(server);
    return server;
  });
}

function exchange(address: string, payload: DesktopAppActivationRequest) {
  return new Promise<DesktopAppActivationResponse>((resolve, reject) => {
    const socket = NodeNet.createConnection(address);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)) as DesktopAppActivationResponse);
    });
  });
}

describe("desktop app control server", () => {
  it.effect("roundtrips a request and removes its socket on shutdown", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-control-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const received: DesktopAppActivationRequest[] = [];
        const server = await startDesktopAppControlServer({
          ...target,
          userId,
          handle: async (input) => {
            received.push(input);
            return {
              version: 1,
              requestId: input.requestId,
              ok: true,
              projectId: ProjectId.make("project-1"),
              threadId: ThreadId.make("thread-1"),
            };
          },
          cancel: () => undefined,
          onReclaimError: () => undefined,
        });
        openServers.push(server);

        const response = await exchange(target.address, request("request-1", platform));

        expect(received).toHaveLength(1);
        expect(response).toMatchObject({ ok: true, requestId: "request-1" });
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
        if (target.directory !== null) {
          await expect(NodeFSP.stat(target.address)).rejects.toMatchObject({ code: "ENOENT" });
        }
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("cancels a queued request when the client disconnects", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-cancel-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        let resolveCanceled: (requestId: string) => void = () => undefined;
        const canceled = new Promise<string>((resolve) => {
          resolveCanceled = resolve;
        });
        const server = await startDesktopAppControlServer({
          ...target,
          userId,
          handle: () => new Promise(() => undefined),
          cancel: resolveCanceled,
          onReclaimError: () => undefined,
        });
        openServers.push(server);
        const socket = NodeNet.createConnection(target.address);
        await new Promise<void>((resolve, reject) => {
          socket.once("error", reject);
          socket.once("connect", () => {
            socket.write(`${JSON.stringify(request("request-canceled", platform))}\n`, () => {
              socket.destroy();
              resolve();
            });
          });
        });

        await expect(canceled).resolves.toBe("request-canceled");
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  // Two desktop apps can share one state dir, such as nightly and a preview build.
  it.effect("keeps a newer app's socket when an older app on the same state dir quits", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      if (platform === "win32") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-takeover-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const older = await startOkServer(target, userId);
        await startOkServer(target, userId);

        await older.close();

        await expect(
          exchange(target.address, request("after-quit", platform)),
        ).resolves.toMatchObject({ ok: true, requestId: "after-quit" });
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("binds its address again after the socket file is removed", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      if (platform === "win32") return;
      yield* Effect.promise(async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-app-reclaim-test-"));
        const target = makeTarget(NodePath.join(root, "userdata"), platform, userId);
        const server = await startOkServer(target, userId);

        await NodeFSP.unlink(target.address);
        await server.reclaim();

        await expect(
          exchange(target.address, request("reclaimed", platform)),
        ).resolves.toMatchObject({
          ok: true,
          requestId: "reclaimed",
        });
        await NodeFSP.rm(root, { recursive: true, force: true });
      });
    }),
  );

  it.effect("restores the missing control socket on focus even with no directory reports", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-focus-" });
      const target = makeTarget(stateDir, platform, yield* HostProcess.UserId);
      const layer = activationLayer(stateDir, platform);
      yield* Effect.gen(function* () {
        const activation = yield* DesktopAppActivation.DesktopAppActivation;
        yield* activation.start;
        const focus = () =>
          Effect.promise(async () => {
            for (const listener of app.listeners("browser-window-focus")) await listener();
          });
        yield* focus();
        yield* fs.remove(target.address);
        yield* focus();
        expect(yield* fs.exists(target.address)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layer));
      expect(app.listenerCount("browser-window-focus")).toBe(0);
      expect(yield* fs.exists(target.address)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails an in-flight request when the renderer process is gone", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-crash-test-" });
      const stateDir = NodePath.join(root, "userdata");
      const target = makeTarget(stateDir, platform, userId);

      let resolveDispatched: () => void = () => undefined;
      const dispatched = new Promise<void>((resolve) => {
        resolveDispatched = resolve;
      });
      const webContents = Object.assign(new NodeEvents.EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => "t3code://app/",
        send: (channel: string) => {
          if (channel === DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL) resolveDispatched();
        },
      });

      const layer = activationLayer(stateDir, platform, webContents);

      yield* Effect.gen(function* () {
        const activation = yield* DesktopAppActivation.DesktopAppActivation;
        yield* activation.start;
        yield* activation.setRendererReady(true);

        const response = exchange(target.address, request("before-crash", platform));
        yield* Effect.promise(() => dispatched);
        webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });

        // A late reply from the crashed renderer cannot complete the request.
        yield* activation.complete({
          version: 1,
          requestId: "before-crash",
          ok: false,
          code: "internal-error",
          message: "late reply",
        });
        expect(yield* Effect.promise(() => response)).toMatchObject({
          ok: false,
          requestId: "before-crash",
          code: "renderer-unavailable",
        });
        expect(webContents.listenerCount("render-process-gone")).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to register or dispatch to an untrusted origin or missing getURL", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const userId = yield* HostProcess.UserId;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-untrusted-origin-" });
      const stateDir = NodePath.join(root, "userdata");
      const target = makeTarget(stateDir, platform, userId);

      let currentUrl: string | undefined = "https://evil.example/";
      let includeGetUrl = true;
      const sent: DesktopAppActivationRequest[] = [];
      const webContents = Object.assign(new NodeEvents.EventEmitter(), {
        isDestroyed: () => false,
        get getURL() {
          return includeGetUrl ? () => currentUrl : undefined;
        },
        send: (channel: string, payload: DesktopAppActivationRequest) => {
          if (channel === DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL) sent.push(payload);
        },
      });

      const layer = activationLayer(stateDir, platform, webContents);

      yield* Effect.gen(function* () {
        const activation = yield* DesktopAppActivation.DesktopAppActivation;
        yield* activation.start;

        for (const untrustedUrl of [
          "https://evil.example/",
          "file:///etc/passwd",
          "data:text/html,hi",
          "about:blank",
          "t3code://evil/",
          "t3code-dev://app/",
        ]) {
          currentUrl = untrustedUrl;
          yield* activation.setRendererReady(true);
          expect(webContents.listenerCount("did-start-navigation")).toBe(0);
        }

        // Missing getURL fails closed rather than bypassing the origin check.
        includeGetUrl = false;
        yield* activation.setRendererReady(true);
        expect(webContents.listenerCount("did-start-navigation")).toBe(0);

        // Start a request while unregistered, verify nothing was sent, then cancel via disconnect.
        const socket = NodeNet.createConnection(target.address);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              socket.once("error", reject);
              socket.once("connect", () => {
                socket.write(`${JSON.stringify(request("denied-origin", platform))}\n`, () => {
                  socket.destroy();
                  resolve();
                });
              });
            }),
        );
        expect(sent).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "delivers requests for a trusted origin and immediately fails in-flight requests on navigation or origin drift",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const userId = yield* HostProcess.UserId;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-trusted-nav-" });
        const stateDir = NodePath.join(root, "userdata");
        const target = makeTarget(stateDir, platform, userId);

        let currentUrl = "t3code://app/chat";
        const sent: DesktopAppActivationRequest[] = [];
        let onDispatched: ((payload: DesktopAppActivationRequest) => void) | undefined;
        const webContents = Object.assign(new NodeEvents.EventEmitter(), {
          isDestroyed: () => false,
          getURL: () => currentUrl,
          send: (channel: string, payload: DesktopAppActivationRequest) => {
            if (channel === DESKTOP_APP_ACTIVATION_REQUEST_CHANNEL) {
              sent.push(payload);
              onDispatched?.(payload);
            }
          },
        });

        const layer = activationLayer(stateDir, platform, webContents);

        yield* Effect.gen(function* () {
          const activation = yield* DesktopAppActivation.DesktopAppActivation;
          yield* activation.start;
          yield* activation.setRendererReady(true);

          // 1. Trusted origin: request is delivered and completes normally.
          const delivered = new Promise<DesktopAppActivationRequest>((resolve) => {
            onDispatched = resolve;
          });
          const okResponse = exchange(target.address, request("trusted-ok", platform));
          const received = yield* Effect.promise(() => delivered);
          expect(received.requestId).toBe("trusted-ok");
          yield* activation.complete({
            version: 1,
            requestId: "trusted-ok",
            ok: true,
            projectId: ProjectId.make("project-1"),
            threadId: ThreadId.make("thread-1"),
          });
          expect(yield* Effect.promise(() => okResponse)).toMatchObject({
            ok: true,
            requestId: "trusted-ok",
          });

          // 2. Navigating away mid-request immediately fails in-flight request with renderer-unavailable.
          const midFlightDispatched = new Promise<DesktopAppActivationRequest>((resolve) => {
            onDispatched = resolve;
          });
          const navResponse = exchange(target.address, request("mid-flight-nav", platform));
          yield* Effect.promise(() => midFlightDispatched);
          currentUrl = "https://evil.example/";
          webContents.emit("did-start-navigation", {
            isMainFrame: true,
            isSameDocument: false,
            url: currentUrl,
          });
          expect(yield* Effect.promise(() => navResponse)).toMatchObject({
            ok: false,
            requestId: "mid-flight-nav",
            code: "renderer-unavailable",
          });
          expect(webContents.listenerCount("did-start-navigation")).toBe(0);

          // 3. Origin drift before dispatch (without a navigation event) fails closed before send.
          currentUrl = "t3code://app/chat";
          yield* activation.setRendererReady(true);
          const sentCountBeforeDrift = sent.length;
          currentUrl = "file:///etc/passwd";
          const driftedResponse = exchange(
            target.address,
            request("drifted-before-send", platform),
          );
          expect(yield* Effect.promise(() => driftedResponse)).toMatchObject({
            ok: false,
            requestId: "drifted-before-send",
            code: "renderer-unavailable",
          });
          expect(sent.length).toBe(sentCountBeforeDrift);
          expect(webContents.listenerCount("did-start-navigation")).toBe(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
