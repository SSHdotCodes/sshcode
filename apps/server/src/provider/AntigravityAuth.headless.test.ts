// @effect-diagnostics nodeBuiltinImport:off - the test stands in for the agent's own loopback listener with node:http.
import * as NodeHttp from "node:http";
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as AcpSchema from "effect-acp/compat";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAntigravityAuth, type AntigravityAuthRuntime } from "./AntigravityAuth.ts";
import {
  buildAntigravityAcpSpawnInput,
  makeAntigravityStderrHandler,
  prepareAntigravityProfile,
} from "./antigravityAuthSupport.ts";

const owner = "phone-session";
const python = NodeChildProcess.spawnSync("python3", ["-c", "pass"]).status === 0;
const initialized = {
  protocolVersion: 1,
  authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
} satisfies AcpSchema.InitializeResponse;

it.layer(NodeServices.layer)("Antigravity sign-in on a server without a browser", (it) => {
  it.effect.skipIf(!python || HostProcess.Platform.defaultValue() === "win32")(
    "hands the Google link to the client and delivers the pasted return URL to the server's loopback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped();

        // The agent's loopback listener, which only the server's own machine can reach.
        const received = yield* Deferred.make<string>();
        const listener = NodeHttp.createServer((request, response) => {
          Deferred.doneUnsafe(received, Effect.succeed(request.url ?? ""));
          response.end("signed in");
        });
        const port = yield* Effect.acquireRelease(
          Effect.callback<number>((resume) => {
            listener.listen(0, "127.0.0.1", () => {
              const address = listener.address();
              resume(Effect.succeed(typeof address === "object" && address ? address.port : 0));
            });
          }),
          () => Effect.sync(() => listener.close()),
        );
        const authorizationUrl = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/`)}&state=made-up-state`;

        // A headless Linux server: no display, no desktop, and SSHCode told not to open browsers.
        const profile = yield* prepareAntigravityProfile({
          profileDirectory: path.join(directory, "profile"),
          userHome: path.join(directory, "home"),
          runtimeExecutablePath: process.execPath,
          platform: "linux",
          baseEnv: { PATH: process.env.PATH ?? "", T3CODE_NO_BROWSER: "1" },
        });
        const spawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "agy_acp_server.par", harnessPath: "harness" },
          profile,
          cwd: directory,
          baseEnv: { PATH: process.env.PATH ?? "", T3CODE_NO_BROWSER: "1" },
        });
        assert.isUndefined(spawn.env?.DISPLAY);

        const auth = yield* makeAntigravityAuth({
          instanceId: ProviderInstanceId.make("antigravity_pro"),
          makeRuntime: (input) =>
            Effect.succeed({
              initialize: () => Effect.succeed(initialized),
              start: () =>
                Effect.gen(function* () {
                  // The managed runtime opens sign-in with Python's webbrowser, as this does.
                  const child = yield* spawner.spawn(
                    ChildProcess.make(
                      "python3",
                      [
                        "-I",
                        "-c",
                        "import sys,webbrowser; sys.exit(0 if webbrowser.open(sys.argv[1]) else 3)",
                        authorizationUrl,
                      ],
                      { env: spawn.env ?? {}, extendEnv: false, cwd: directory },
                    ),
                  );
                  const [stderr, exitCode] = yield* Effect.all(
                    [
                      collectUint8StreamText({ stream: child.stderr, maxBytes: 64_000 }),
                      child.exitCode,
                    ],
                    { concurrency: "unbounded" },
                  );
                  assert.equal(Number(exitCode), 0);
                  yield* makeAntigravityStderrHandler(input)(stderr.text);
                  // Google finishes once the agent's listener has the code.
                  yield* Deferred.await(received);
                  return {
                    sessionId: "made-up-session",
                    initializeResult: initialized,
                    sessionSetupResult: { sessionId: "made-up-session" },
                    modelConfigId: "model",
                  } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult;
                }).pipe(Effect.scoped, Effect.orDie),
              request: () => Effect.succeed({}),
            } satisfies AntigravityAuthRuntime),
          onAuthenticated: () => Effect.void,
          onSignedOut: Effect.void,
        });

        const started = yield* auth.controller.start(owner);
        const waiting = yield* auth.controller.subscribe(owner).pipe(
          Stream.filter((state) => state.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        // The client gets the link to open on the device in hand, and a field for the return URL.
        assert.deepEqual(waiting.interaction, {
          type: "browser",
          id: started.flowId!,
          url: authorizationUrl,
          requiresConsent: false,
          acceptsCallback: true,
        });

        // The phone's browser lands on 127.0.0.1, which fails there; the user pastes that URL.
        yield* auth.controller.complete(owner, {
          flowId: started.flowId!,
          callbackUrl: `http://127.0.0.1:${port}/?state=made-up-state&code=made-up-code`,
        });
        assert.equal(yield* Deferred.await(received), "/?state=made-up-state&code=made-up-code");
        const done = yield* auth.controller.subscribe(owner).pipe(
          Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.equal(done.phase, "succeeded");
        assert.equal(done.message, "Signed in with Google.");
      }),
  );
});
