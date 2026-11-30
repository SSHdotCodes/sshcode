// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercises CLI discovery against an isolated HTTP listener.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { cli } from "../binCli.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ControlListener from "../control/ControlListener.ts";
import * as Devices from "../e2e/E2eDeviceStore.ts";
import * as Enrollment from "../e2e/E2eEnrollment.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { confirmE2eChange } from "./e2e.ts";

const makeTerminal = (readLine: Terminal.Terminal["readLine"]) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    readInput: Effect.die("Unexpected terminal input."),
    readLine,
    display: () => Effect.void,
  });

it.effect("refuses CLI reset without a terminal or --yes", () =>
  Effect.gen(function* () {
    const run = Command.runWith(cli, { version: "test", renderErrors: false });
    const refused = yield* run(["e2e", "reset"]).pipe(Effect.flip);
    expect(refused.message).toContain("Pass --yes");
    // A temp data directory: never discover (and reset) the developer's own server.
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-e2e-cli-reset-" });
    const confirmed = yield* run(["e2e", "reset", "--yes", "--base-dir", baseDir]).pipe(
      Effect.flip,
    );
    expect((confirmed as { readonly _tag?: string })._tag).toBe("NoRunningServerError");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer))),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "discovers the server and manages headless devices through the real Unix control channel",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "t3-e2e-cli-",
      });
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir);
      const runtimeStatePath = path.join(stateDir, "server-runtime.json");
      const control = yield* ControlListener.start({
        runtimeStatePath,
        desktop: false,
        deviceManagement: {
          store: yield* Devices.E2eDeviceStore,
          enrollment: yield* Enrollment.E2eEnrollment,
        },
      });
      const main = yield* NodeHttpServer.make(NodeHttp.createServer, {
        host: "127.0.0.1",
        port: 0,
      });
      yield* main.serve(
        HttpServerRequest.HttpServerRequest.pipe(
          Effect.map((request) =>
            request.url === "/.well-known/t3/environment"
              ? HttpServerResponse.jsonUnsafe({
                  environmentId: "control-cli-test",
                  label: "Control CLI test",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.1",
                  capabilities: { repositoryIdentity: true },
                })
              : HttpServerResponse.empty({ status: 404 }),
          ),
        ),
      );
      if (!("port" in main.address)) return yield* Effect.die("Expected a TCP test address.");
      yield* persistServerRuntimeState({
        path: runtimeStatePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: main.address.port,
          controlSocketPath: control.path,
        }),
      });

      const run = Command.runWith(cli, { version: "test", renderErrors: false });
      const originalFiles = yield* fs.readDirectory(stateDir);
      yield* run(["e2e", "status", "--base-dir", baseDir]);
      yield* run(["e2e", "preflight", "--base-dir", baseDir]);
      const logs = yield* TestConsole.logLines;
      expect(logs.map((line) => JSON.parse(String(line)))).toEqual([
        { controlChannel: true, e2eAvailable: false, requireState: "off", status: "normal" },
        { blockers: [] },
      ]);
      expect(yield* fs.readDirectory(stateDir)).toEqual(originalFiles);
      // A key that begins with "-" reads as a flag here; a person would put "--" before it.
      let key = generateKeyPair(nodeNoisePrimitives);
      while (Buffer.from(key.publicKey).toString("base64url").startsWith("-"))
        key = generateKeyPair(nodeNoisePrimitives);
      key.privateKey.fill(0);
      const publicKey = Buffer.from(key.publicKey).toString("base64url");
      yield* run(["e2e", "enroll-key", publicKey, "Headless client", "--base-dir", baseDir]);
      const enrolled = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        device: { id: string };
      };
      yield* run(["e2e", "devices", "list", "--base-dir", baseDir]);
      const devices = JSON.parse(String((yield* TestConsole.logLines).at(-1)));
      expect(devices).toMatchObject({
        devices: [{ publicKey, label: "Headless client", enrolledVia: "key" }],
      });
      const refused = yield* run(["e2e", "remove", enrolled.device.id, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );
      expect(refused.message).toContain("Pass --yes");
      yield* run(["e2e", "remove", enrolled.device.id, "--yes", "--base-dir", baseDir]);
      yield* run(["e2e", "devices", "--base-dir", baseDir]);
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toMatchObject({
        devices: [],
      });

      const start = yield* ControlClient.request({
        runtimeStatePath,
        method: "POST",
        route: "/e2e/enroll",
        body: '{"mode":"typed"}',
      });
      const { id } = JSON.parse(start) as { id: string };
      yield* ControlClient.request({
        runtimeStatePath,
        method: "DELETE",
        route: `/e2e/enroll/${id}`,
      });
      const events = yield* ControlClient.requestLines({
        runtimeStatePath,
        route: `/e2e/enroll/${id}/events`,
      }).pipe(Stream.runCollect);
      expect(events).toEqual(["cancelled"]);
    }).pipe(
      Effect.provide(
        Enrollment.layer.pipe(
          Layer.provideMerge(Devices.layer),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-e2e-cli-store-" })),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("control-cli-test")),
              getDescriptor: Effect.die("Unexpected server descriptor request."),
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer),
          ),
        ),
      ),
    ),
);

it.effect("asks for the machine name on a terminal even with --yes", () =>
  Effect.gen(function* () {
    const confirm = confirmE2eChange({ isTty: true, yes: true }).pipe(
      Effect.provideService(HostProcess.Hostname, "owner-mac"),
    );
    const refused = yield* confirm.pipe(
      Effect.provideService(Terminal.Terminal, makeTerminal(Effect.succeed("other-mac"))),
      Effect.flip,
    );
    expect(refused.reason).toBe("name-mismatch");
    yield* confirm.pipe(
      Effect.provideService(Terminal.Terminal, makeTerminal(Effect.succeed("owner-mac"))),
    );
  }),
);
