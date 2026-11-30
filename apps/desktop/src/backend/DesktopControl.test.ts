// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercises discovery against a real Unix socket.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopControl from "./DesktopControl.ts";

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses the active backend's published socket when a dev window uses userdata",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "t3-desktop-control-",
      });
      const socketPath = path.join(baseDir, "published.sock");
      const challenge = "a".repeat(32);
      const bytes = Buffer.alloc(32, 0xc5);
      const challengeDir = path.join(baseDir, "userdata", "control", "ch");
      yield* fs.makeDirectory(challengeDir, { recursive: true });
      yield* fs.writeFile(path.join(challengeDir, challenge), bytes);
      yield* fs.makeDirectory(path.join(baseDir, "dev"));
      for (const [dir, pid, controlSocketPath] of [
        ["userdata", 101, socketPath],
        ["dev", 102, path.join(baseDir, "unrelated.sock")],
      ] as const) {
        yield* fs.writeFileString(
          path.join(baseDir, dir, "server-runtime.json"),
          JSON.stringify({ pid, controlSocketPath }),
        );
      }
      const server = yield* NodeHttpServer.make(NodeHttp.createServer, { path: socketPath });
      yield* server.serve(
        HttpServerRequest.HttpServerRequest.pipe(
          Effect.map((request) => {
            if (request.url === "/control/challenge")
              return HttpServerResponse.jsonUnsafe({ id: challenge });
            if (
              request.headers.authorization !==
              `T3-Control ${challenge}.${bytes.toString("base64url")}`
            ) {
              return HttpServerResponse.empty({ status: 401 });
            }
            return HttpServerResponse.text(request.url);
          }),
        ),
      );
      const dependencies = Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: baseDir,
          homeDirectory: baseDir,
          platform: "darwin",
          processArch: "arm64",
          appVersion: "0.0.0",
          appPath: baseDir,
          isPackaged: false,
          resourcesPath: baseDir,
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            DesktopConfig.layerTest({
              T3CODE_HOME: baseDir,
              VITE_DEV_SERVER_URL: "http://localhost:5173",
            }),
          ),
        ),
        Layer.mock(DesktopBackendPool.DesktopBackendPool)({
          primary: Effect.succeed({
            id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
            label: Effect.succeed("Test backend"),
            start: Effect.void,
            stop: () => Effect.void,
            currentConfig: Effect.succeedNone,
            snapshot: Effect.succeed({
              activePid: Option.some(101),
              desiredRunning: true,
              ready: true,
              restartAttempt: 0,
              restartScheduled: false,
            }),
            waitForReady: () => Effect.succeed(true),
          }),
        }),
      );
      const readStatus = Effect.flatMap(
        DesktopControl.DesktopControl,
        (control) => control.status,
      ).pipe(Effect.provide(DesktopControl.layer.pipe(Layer.provide(dependencies))));
      expect(yield* readStatus).toBe("/e2e/status");
      yield* fs.writeFileString(
        path.join(baseDir, "userdata", "server-runtime.json"),
        JSON.stringify({ pid: 103, controlSocketPath: socketPath }),
      );
      expect(yield* readStatus.pipe(Effect.flip)).toMatchObject({ stage: "discovery" });
    }).pipe(Effect.provide(NodeServices.layer)),
);
