// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate ephemeral Ed25519 fixtures using Node’s signing API.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspects the staged runner file on disk.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hasEnded } from "@t3tools/shared/testing/processEnds";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import { SshCommandError } from "./errors.ts";
import { SERVER_DOWNLOADS_UNAVAILABLE, ServerDownloadsPublished } from "@t3tools/shared/cliRelease";
import * as SshTunnel from "./tunnel.ts";

const TEST_NODE_ENGINE_RANGE = "^22.16 || ^23.11 || >=24.10";

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeDelayedSuccessfulProcess = (stdout: string, delayMs: number) => {
  const process = makeSuccessfulProcess(stdout);
  return {
    ...process,
    exitCode: Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.as(ChildProcessSpawner.ExitCode(0)),
    ),
  };
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args : [];
}

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;
const NODE_SCRIPT = {
  nodeScriptPath: "/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs",
} as const;

describe("ssh tunnel scripts", () => {
  it("installs and runs the release archive without Node, npm, or npx", () => {
    const script = SshTunnel.buildRemoteT3RunnerScript(ARCHIVE);

    assert.include(script, "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'");
    assert.include(script, "T3_NODE_SCRIPT_PATH=''");
    assert.include(
      script,
      "T3_RELEASE_BASE_URL='https://github.com/SSHdotCodes/sshcode/releases/download'",
    );
    assert.include(script, 'T3_RUNTIME_DIR="$HOME/.sshcode/runtime/versions/$T3_ARCHIVE_VERSION"');
    assert.include(script, 'T3_ARCHIVE="t3-$T3_ARCHIVE_VERSION-$T3_PLATFORM-$T3_ARCH.tar.gz"');
    assert.include(script, "SHA256SUMS");
    assert.include(script, 'exec "$T3_RUNTIME_DIR/sshcode" "$@"');
    assert.notInclude(script, "npx");
    assert.notInclude(script, "npm exec");
    assert.notInclude(script, "sshcode@latest");
    assert.notInclude(script, 'exec t3 "$@"');
    // Concurrent launches serialize on a per-version mkdir lock and recheck
    // the completion marker after acquiring it.
    assert.include(
      script,
      'T3_LOCK="$HOME/.sshcode/runtime/versions/.$T3_ARCHIVE_VERSION.install.lock"',
    );
    // The noclobber redirect exclusively creates the owner file. A dead owner
    // is reclaimed at once, a never-published owner after a short grace.
    assert.include(script, "while ! t3_claim_lock 2>/dev/null; do");
    assert.include(script, 'mkdir "$T3_LOCK" && (set -C;');
    assert.include(script, 'if ! kill -0 "$T3_LOCK_OWNER" 2>/dev/null; then');
    assert.include(script, 'if [ "$T3_LOCK_UNOWNED" -ge 5 ]; then');
    assert.include(script, 'if [ "$T3_LOCK_WAITED" -ge 360 ]; then');
    assert.include(script, '"$T3_STAGING/SHA256SUMS" 30');
    assert.include(script, '"$T3_STAGING/$T3_ARCHIVE" 240');
    assert.include(script, "--proto =https --max-redirs 0");
    assert.notInclude(script, "curl -fsSL");
    assert.include(script, "https://api.github.com/repos/SSHdotCodes/sshcode/releases/tags/v");
    // Keep awk portable to older mawk (1.3.4-20200120) and BusyBox: no {N} brace repetitions.
    assert.notInclude(script, "{64}");
    assert.notInclude(script, "{128}");
    assert.notInclude(script, "{4}");
    assert.notInclude(script, "T3_LOCK_CANDIDATE");
    assert.notInclude(script, "-mmin");
    assert.equal(script.split("if ! t3_runtime_ready; then").length - 1, 2);
    assert.isBelow(
      script.indexOf('"$T3_STAGING/sshcode" --version'),
      script.indexOf('> "$T3_STAGING/.install-complete"'),
    );
    // Node discovery is defined for the dev path but only ever invoked inside
    // the node-script branch, which the archive path skips entirely.
    assert.equal(script.split("ensure_remote_node_path || true").length - 1, 1);
    assert.isBelow(
      script.indexOf("ensure_remote_node_path || true"),
      script.indexOf('exec node "$T3_NODE_SCRIPT_PATH" "$@"'),
    );
    assert.isBelow(
      script.indexOf('exec node "$T3_NODE_SCRIPT_PATH" "$@"'),
      script.indexOf("T3_ARCHIVE_VERSION="),
    );

    const launch = SshTunnel.buildRemoteLaunchScript({
      ...ARCHIVE,
      releaseBaseUrl: "https://mirror.example/t3/",
    });
    assert.include(launch, "T3_ARCHIVE_MODE=1");
    assert.include(launch, "T3_RELEASE_BASE_URL='https://mirror.example/t3'");
    assert.include(launch, '"$RUNNER_FILE" __ssh-helper pick-port "$PORT_FILE"');
    assert.include(launch, '"$RUNNER_FILE" __ssh-helper wait-ready "$REMOTE_PORT"');
    assert.include(launch, '"$RUNNER_FILE" __ssh-helper runtime-port "$DEFAULT_RUNTIME_FILE"');
    assert.include(SshTunnel.buildRemoteLaunchScript(NODE_SCRIPT), "T3_ARCHIVE_MODE=0");
  });

  it("rejects archive versions that are not a single exact version segment", () => {
    for (const archiveVersion of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3-preview.1 x",
      "1.2.3-preview.1\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript({ archiveVersion }),
        SshTunnel.SshInvalidArchiveVersionError,
        undefined,
        archiveVersion,
      );
    }
    assert.include(
      SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
      "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
  });

  it("refuses to build a runner with neither an archive version nor a node script", () => {
    for (const input of [undefined, {}, { archiveVersion: "  " }, { nodeScriptPath: null }]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript(input),
        SshTunnel.SshMissingRunnerError,
      );
    }
    assert.throws(() => SshTunnel.buildRemoteLaunchScript(), SshTunnel.SshMissingRunnerError);
  });

  it("rejects unsafe releaseBaseUrl values, invalid archive digests, and invalid public keys", () => {
    for (const releaseBaseUrl of [
      "http://mirror.example/t3",
      "http://127.0.0.1:8080/t3",
      "file:///tmp/mirror",
      "ftp://mirror.example/t3",
      "https://user:pass@mirror.example/t3",
      "https://mirror.example/t3?x=1",
      "https://mirror.example/t3#frag",
      "https://mirror.example/t3/../evil",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript({ ...ARCHIVE, releaseBaseUrl }),
        SshTunnel.SshInvalidReleaseBaseUrlError,
        undefined,
        releaseBaseUrl,
      );
    }

    assert.throws(
      () => SshTunnel.buildRemoteT3RunnerScript({ ...ARCHIVE, trustedArchiveDigests: {} }),
      SshTunnel.SshInvalidArchiveDigestError,
    );
    assert.throws(
      () =>
        SshTunnel.buildRemoteT3RunnerScript({
          ...ARCHIVE,
          trustedArchiveDigests: { "linux-x64": "not-a-sha256" },
        }),
      SshTunnel.SshInvalidArchiveDigestError,
    );
    assert.throws(
      () =>
        SshTunnel.buildRemoteT3RunnerScript({
          ...ARCHIVE,
          trustedPublicKeys: ["not-a-pem"],
        }),
      SshTunnel.SshInvalidReleasePublicKeyError,
    );
  });

  it("does not hard-code a remote node engine range", () => {
    const script = SshTunnel.buildRemoteT3RunnerScript(NODE_SCRIPT);

    assert.include(script, "T3_NODE_ENGINE_RANGE=''");
    assert.notInclude(script, TEST_NODE_ENGINE_RANGE);
  });

  it("builds the remote t3 runner with a node script override", () => {
    const script = SshTunnel.buildRemoteT3RunnerScript({
      ...NODE_SCRIPT,
      nodeEngineRange: TEST_NODE_ENGINE_RANGE,
    });

    assert.include(
      script,
      "T3_NODE_SCRIPT_PATH='/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs'",
    );
    assert.include(script, 'exec node "$T3_NODE_SCRIPT_PATH" "$@"');
    assert.include(script, "T3_ARCHIVE_VERSION=''");
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/bin"');
    assert.include(script, `T3_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`);
    assert.include(script, "remote_node_satisfies_engine()");
    assert.include(script, "function satisfiesSemverRange");
    assert.include(script, "satisfiesSemverRange(rawVersion, range)");
    assert.include(script, 'prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"');
    assert.include(script, 'prepend_path_if_dir "$VOLTA_HOME/bin"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.asdf/shims"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/share/mise/shims"');
    assert.include(script, 'eval "$(fnm env --shell bash)"');
    assert.include(script, "fnm use --silent-if-unchanged");
    assert.include(script, "fnm use default");
    assert.include(script, 'prepend_path_if_dir "$HOME/.nodenv/shims"');
    assert.include(script, 'NVM_DIR="$HOME/.nvm"');
    assert.include(script, "nvm use --silent default");
    assert.include(script, 'for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin');
    assert.notInclude(script, "ensure $NVM_DIR/nvm.sh is available");
    assert.notInclude(script, "npx");
  });

  it("embeds the runner in the launch script byte for byte", () => {
    const runner = SshTunnel.buildRemoteT3RunnerScript(ARCHIVE);
    assert.include(runner, 'printf \'%s\\n\' "$$" > "$T3_LOCK/pid"');
    assert.include(SshTunnel.buildRemoteLaunchScript(ARCHIVE), runner);
  });

  it("uses the remote t3 runner for launch and pairing scripts", () => {
    const stateKey = "711bc738002d72fd";
    const launch = SshTunnel.buildRemoteLaunchScript(ARCHIVE);
    const devLaunch = SshTunnel.buildRemoteLaunchScript({
      ...NODE_SCRIPT,
      nodeEngineRange: TEST_NODE_ENGINE_RANGE,
    });

    assert.include(
      launch,
      '[ -n "$REMOTE_PID" ] && [ -n "$REMOTE_PORT" ] && server_running "$REMOTE_PID"',
    );
    assert.include(launch, "RUNNER_CHANGED=1");
    assert.include(launch, "ensure_remote_node_path()");
    assert.include(launch, "if ! ensure_remote_node_path; then");
    assert.include(devLaunch, `T3_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`);
    assert.include(devLaunch, "does not satisfy required range ");
    assert.include(launch, 'kill "$REMOTE_PID" 2>/dev/null || true');
    assert.include(launch, "wait_ready");
    assert.include(launch, '"$RUNNER_FILE" serve --host 127.0.0.1');
    assert.include(launch, '--base-dir "$DEFAULT_SERVER_HOME"');
    assert.notInclude(launch, "server-home");
    assert.include(launch, "Remote SSHCode server did not become ready");
    assert.include(launch, 'wait_ready "60000"');
    assert.include(launch, 'if [ -s "$LOG_FILE" ]; then');
    assert.include(launch, "It wrote nothing to %s");
    assert.include(launch, "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'");
    assert.include(
      SshTunnel.buildRemotePairingScript(stateKey, ARCHIVE),
      '"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json',
    );
    assert.include(
      SshTunnel.buildRemotePairingScript(stateKey, ARCHIVE),
      'PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"',
    );
    assert.notInclude(SshTunnel.buildRemotePairingScript(stateKey, ARCHIVE), "server-home");
    assert.include(
      SshTunnel.buildRemotePairingScript(stateKey, ARCHIVE),
      "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
    assert.include(
      SshTunnel.buildRemoteStopScript(stateKey),
      'if [ "$REMOTE_MANAGED" != "external" ] && [ -n "$REMOTE_PID" ]',
    );
    assert.include(
      SshTunnel.buildRemoteStopScript(stateKey),
      'kill "$REMOTE_PID" 2>/dev/null || true',
    );
    assert.include(
      SshTunnel.buildRemoteStopScript(stateKey),
      'rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"',
    );
    assert.include(
      launch,
      'DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"',
    );
    assert.include(launch, "resolve_default_runtime_port()");
    assert.include(launch, 'DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port');
    assert.include(launch, "if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port))");
    assert.include(
      launch,
      'if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$REMOTE_MANAGED" = "managed" ] && [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ]; then',
    );
    assert.include(launch, 'REMOTE_PORT="$DEFAULT_REMOTE_PORT"');
    assert.include(launch, 'rm -f "$PID_FILE"');
    assert.include(launch, "printf 'external\\n' >\"$MANAGED_FILE\"");
    assert.include(launch, 'if [ -z "$REMOTE_PORT" ]; then');
    assert.isBelow(
      launch.indexOf('if [ "$REMOTE_MANAGED" = "managed" ]'),
      launch.indexOf("printf 'external\\n' >\"$MANAGED_FILE\""),
    );
    assert.isBelow(
      launch.indexOf('DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port'),
      launch.indexOf('elif [ -n "$REMOTE_PID" ]'),
    );
  });

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawnedCommands: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawnedCommands.push(commandArgs(command));
        return makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n');
      }),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE);
      assert.equal(result.remotePort, 3774);
      assert.deepEqual(spawnedCommands[0]?.slice(-5, -1), ["sh", "-l", "-s", "--"]);
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("connects when a startup file there leaves a program running", () => {
    const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
    return Effect.gen(function* () {
      const answerRead = yield* Deferred.make<void>();
      // sshd keeps the command open for as long as that program holds its output.
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => ({
          ...makeSuccessfulProcess(""),
          stdout: Stream.concat(
            Stream.make('loaded nvm\n{"remotePort":3774,', '"serverKind":"managed"}\n').pipe(
              Stream.encodeText,
            ),
            Stream.fromEffect(Deferred.succeed(answerRead, undefined)).pipe(
              Stream.flatMap(() => Stream.never),
            ),
          ),
          stderr: Stream.never,
          exitCode: Effect.never,
        })),
      );
      const fiber = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* Deferred.await(answerRead);
      yield* TestClock.adjust(Duration.seconds(2));
      assert.deepEqual(yield* Fiber.join(fiber), {
        remotePort: 3774,
        remoteServerKind: "managed",
      });
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer())));
  });

  it.effect(
    "returns actionable release settings errors without exposing the value or starting SSH",
    () =>
      Effect.gen(function* () {
        const target = {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        } as const;
        const badMirror = {
          ...ARCHIVE,
          releaseBaseUrl: "https://private-marker@example.test/download",
        };
        const launch = yield* Effect.flip(
          SshTunnel.launchOrReuseRemoteServer(target, undefined, badMirror),
        );
        assert.equal(launch._tag, "SshLaunchError");
        assert.include(launch.message, "HTTPS");
        assert.notInclude(launch.message, "private-marker");
        const pair = yield* Effect.flip(
          SshTunnel.issueRemotePairingToken(target, undefined, {
            ...ARCHIVE,
            env: { T3CODE_RELEASE_ARCHIVE_SHA256: "private-marker" },
          }),
        );
        assert.equal(pair._tag, "SshPairingError");
        assert.include(pair.message, "SHA-256");
        assert.notInclude(pair.message, "private-marker");
      }).pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("unexpected SSH command")),
            ),
          ),
        ),
      ),
  );

  it.effect("allows cold remote launches to exceed the default SSH command timeout", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeDelayedSuccessfulProcess('{"remotePort":3774}\n', 75_000)),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        SshTunnel.launchOrReuseRemoteServer(target, undefined, NODE_SCRIPT),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(75));

      const result = yield* Fiber.join(fiber);
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("gives cold archive launches a larger budget than node-script launches", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeDelayedSuccessfulProcess('{"remotePort":3774}\n', 800_000)),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(800));

      const result = yield* Fiber.join(fiber);
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(layerProcess));
  });

  it("allows the remote port picker to run without a state file path", () => {
    assert.include(SshTunnel.REMOTE_PICK_PORT_SCRIPT, 'const filePath = process.argv[2] ?? "";');
  });

  it.effect("bounds each HTTP readiness probe so retries cannot hang on one request", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          SshTunnel.waitForHttpReady({
            baseUrl: "http://127.0.0.1:41773/",
            timeoutMs: 1_000,
            intervalMs: 100,
            probeTimeoutMs: 250,
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1_000));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "SSHCode on that computer did not start in time");
      }
    }).pipe(
      Effect.provide(
        Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, hangingHttpClient)),
      ),
    ),
  );

  it("preserves primitive readiness reason values in diagnostic output", () => {
    assert.deepEqual(
      SshTunnel.describeReadinessCause({
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      }),
      {
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      },
    );
  });

  it.effect("accepts pretty-printed pairing JSON from the remote CLI", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(NodeServices.layer, layerSpawner);
    return Effect.gen(function* () {
      const result = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(NodeServices.layer, layerSpawner);
    return Effect.gen(function* () {
      const result = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect(
    "refuses an SSH environment before any SSH work while releases carry no server download",
    () =>
      Effect.gen(function* () {
        const spawned: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => spawned.push(commandArgs(command))).pipe(
            Effect.as(makeSuccessfulProcess('{"remotePort":3773}\n')),
          ),
        );
        const ensure = (
          serverDownloadsPublished: boolean,
          runner: SshTunnel.RemoteT3RunnerOptions,
        ) =>
          Effect.gen(function* () {
            const manager = yield* SshTunnel.SshEnvironmentManager;
            return yield* Effect.result(
              manager.ensureEnvironment({
                alias: "devbox",
                hostname: "devbox",
                username: null,
                port: null,
              }),
            );
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Layer.succeed(HttpClient.HttpClient, testHttpClient),
                Layer.succeed(NetService.NetService, testNetService),
                SshAuth.SshPasswordPrompt.disabledLayer,
                SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(runner) }),
                Layer.succeed(ServerDownloadsPublished, serverDownloadsPublished),
              ),
            ),
            Effect.scoped,
          );

        const refused = yield* ensure(false, ARCHIVE);
        assert.isTrue(Result.isFailure(refused));
        if (Result.isFailure(refused)) {
          assert.equal(refused.failure._tag, "SshLaunchError");
          assert.equal(refused.failure.message, SERVER_DOWNLOADS_UNAVAILABLE);
        }
        assert.deepEqual(spawned, []);

        // Downloads on, the archive runner goes on to resolve the host over SSH.
        yield* Effect.forkChild(ensure(true, ARCHIVE));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(10));
        assert.isAbove(spawned.length, 0);
      }),
  );

  it.effect("keeps the pairing code out of the error when the output can't be read", () => {
    const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess('Welcome to {devbox}\n{"credential": "LCL4R2TPHDKQ"}\n'),
      ),
    );
    return Effect.gen(function* () {
      const error = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE).pipe(
        Effect.flip,
      );
      assert.equal(
        error.message,
        "That computer did not hand out a sign-in. Update SSHCode there, then try connecting again.",
      );
      assert.include(error._tag === "SshPairingError" ? error.stdout : "", "Welcome to {devbox}");
      assert.notInclude(JSON.stringify(error), "LCL4R2TPHDKQ");
    }).pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Without an address, `GatewayPorts yes` in the user's SSH config opens the port to the network.
  it.effect("opens the forwarded port on this computer only", () =>
    Effect.gen(function* () {
      const forwards: Array<string | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (!args.includes("-N"))
          return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
        forwards.push(args[args.indexOf("-L") + 1]);
        return Effect.succeed(makeRunningProcess(() => undefined));
      });
      yield* SshTunnel.SshEnvironmentManager.pipe(
        Effect.flatMap((manager) =>
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HttpClient.HttpClient, testHttpClient),
            Layer.succeed(NetService.NetService, testNetService),
            SshAuth.SshPasswordPrompt.disabledLayer,
            SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
            Layer.succeed(ServerDownloadsPublished, true),
          ),
        ),
        Effect.scoped,
      );
      assert.deepEqual(forwards, ["127.0.0.1:41773:127.0.0.1:3773"]);
    }),
  );

  it.effect("connects and reuses a tunnel whose responses take over a second", () =>
    Effect.gen(function* () {
      // Over a ~1s RTT link each request through the forward takes a few round trips.
      const RESPONSE_MS = 2_500;
      const tunnelSpawned = yield* Deferred.make<void>();
      const reconnectProbed = yield* Deferred.make<void>();
      const forwardReplaced = yield* Deferred.make<void>();
      let forwards = 0;
      let connected = false;
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.sync(() => ++forwards).pipe(
              Effect.flatMap((count) =>
                Deferred.succeed(count === 1 ? tunnelSpawned : forwardReplaced, undefined),
              ),
              Effect.as(makeRunningProcess(() => undefined)),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (connected) yield* Deferred.succeed(reconnectProbed, undefined);
          yield* Effect.sleep(Duration.millis(RESPONSE_MS));
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        Layer.succeed(ServerDownloadsPublished, true),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const ensure = yield* Effect.forkChild(Effect.result(manager.ensureEnvironment(target)));
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : undefined,
        );
        if (Result.isFailure(result)) return;

        connected = true;
        const reconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
        yield* Deferred.await(reconnectProbed);
        yield* TestClock.adjust(Duration.seconds(60));
        const outcome = yield* Effect.raceFirst(
          Fiber.join(reconnect).pipe(Effect.map((environment) => environment.httpBaseUrl)),
          Deferred.await(forwardReplaced).pipe(Effect.as("replaced the forward")),
        );
        assert.equal(outcome, result.success.httpBaseUrl);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("replaces a stale SSH forward without stopping the remote server", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      let stale = false;
      let forwards = 0;
      let stops = 0;
      let kills = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          if (args.includes("-N")) {
            forwards += 1;
            stale = false;
            return makeRunningProcess(() => {
              kills += 1;
            });
          }
          if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--"))
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          if (args.includes("sh")) stops += 1;
          return makeSuccessfulProcess("");
        }),
      );
      const httpClient = HttpClient.make((request) =>
        stale
          ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        Layer.succeed(ServerDownloadsPublished, true),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        yield* manager.ensureEnvironment(target);
        stale = true;
        const reconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
        yield* Deferred.await(probeStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(reconnect);
        assert.equal(forwards, 2);
        assert.equal(kills, 1);
        assert.equal(stops, 0);
        yield* manager.disconnectEnvironment(target);
        assert.equal(stops, 1);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["successful stop", "failed stop"] as const)(
    "closes the tunnel scope and starts fresh after a %s",
    (mode) => {
      const spawnedCommands: Array<ReadonlyArray<string>> = [];
      let tunnelKillCount = 0;
      let stopCommandCount = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          spawnedCommands.push(args);
          if (args.includes("-N")) {
            return makeRunningProcess(() => {
              tunnelKillCount += 1;
            });
          }
          if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          }
          if (args.includes("sh")) {
            stopCommandCount += 1;
            if (mode === "failed stop" && stopCommandCount === 1) {
              return {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                stderr: Stream.make(
                  new TextEncoder().encode(
                    "Remote SSHCode server did not stop within 2 seconds.\n",
                  ),
                ),
              };
            }
            return makeSuccessfulProcess('{"stopped":true}\n');
          }
          return makeSuccessfulProcess("\n");
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        Layer.succeed(ServerDownloadsPublished, true),
      );
      const target = {
        alias: "devbox",
        hostname: "devbox.example.com",
        username: "julius",
        port: 2222,
      } as const;

      return Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;

        const first = yield* manager.ensureEnvironment(target);
        assert.equal(first.httpBaseUrl, "http://127.0.0.1:41773/");
        const firstTunnelArgs = spawnedCommands.find((args) => args.includes("-N"));
        assert.isDefined(firstTunnelArgs);
        assert.include(firstTunnelArgs, "ControlMaster=no");
        assert.include(firstTunnelArgs, "ControlPath=none");
        assert.include(firstTunnelArgs, "ControlPersist=no");
        assert.include(firstTunnelArgs, "ServerAliveInterval=5");
        assert.include(firstTunnelArgs, "ServerAliveCountMax=3");
        assert.deepEqual(firstTunnelArgs?.slice(-2), ["--", "julius@devbox"]);

        const disconnected = yield* Effect.result(manager.disconnectEnvironment(target));
        if (mode === "failed stop") {
          assert.isTrue(Result.isFailure(disconnected));
          if (Result.isFailure(disconnected)) {
            assert.instanceOf(disconnected.failure, SshCommandError);
            assert.equal(
              disconnected.failure.message,
              "Remote SSHCode server did not stop within 2 seconds.",
            );
          }
        } else {
          assert.isTrue(Result.isSuccess(disconnected));
        }
        assert.equal(tunnelKillCount, 1);
        assert.equal(stopCommandCount, 1);

        if (mode === "failed stop") {
          yield* manager.disconnectEnvironment(target);
          assert.equal(tunnelKillCount, 1);
          assert.equal(stopCommandCount, 2);
        }

        yield* manager.ensureEnvironment(target);

        assert.equal(spawnedCommands.filter((args) => args.includes("-N")).length, 2);
        assert.equal(tunnelKillCount, 1);
      }).pipe(
        Effect.provide(layer),
        Effect.scoped,
        Effect.andThen(
          Effect.sync(() => {
            assert.equal(tunnelKillCount, 2);
            assert.equal(stopCommandCount, mode === "failed stop" ? 3 : 2);
          }),
        ),
      );
    },
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 4) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-N")) {
              const tunnel = makeRunningProcess(() => undefined);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
          Layer.succeed(ServerDownloadsPublished, true),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "evicts an unexpectedly exited SSH forward immediately without waiting 5s or stopping remote",
    () =>
      Effect.gen(function* () {
        let forwards = 0;
        let stops = 0;
        let crashFirstTunnel: (() => void) | null = null;
        let firstTunnelAlive = true;
        let probeAttemptedOnDeadTunnel = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            if (args.includes("-N")) {
              forwards += 1;
              if (forwards === 1) {
                let resolveExit: ((code: ChildProcessSpawner.ExitCode) => void) | null = null;
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(101),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
                    resolveExit = (code) => resume(Effect.succeed(code));
                    crashFirstTunnel = () => {
                      firstTunnelAlive = false;
                      resolveExit?.(ChildProcessSpawner.ExitCode(255));
                    };
                    return Effect.sync(() => {
                      resolveExit = null;
                    });
                  }),
                  isRunning: Effect.sync(() => firstTunnelAlive),
                  kill: () =>
                    Effect.sync(() => {
                      firstTunnelAlive = false;
                      resolveExit?.(ChildProcessSpawner.ExitCode(143));
                    }),
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              }
              return makeRunningProcess(() => undefined);
            }
            if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            if (args.includes("sh")) stops += 1;
            return makeSuccessfulProcess("");
          }),
        );
        const httpClient = HttpClient.make((request) =>
          !firstTunnelAlive && forwards === 1
            ? Effect.sync(() => {
                probeAttemptedOnDeadTunnel = true;
              }).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
              ),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, httpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
          Layer.succeed(ServerDownloadsPublished, true),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          yield* manager.ensureEnvironment(target);
          // Simulate ssh forward dying after sleep/keepalive failure.
          crashFirstTunnel?.();
          yield* Effect.yieldNow;
          // Reconnect succeeds immediately (0ms TestClock advance, no 5s probe hang).
          yield* manager.ensureEnvironment(target);
          assert.equal(forwards, 2);
          assert.equal(stops, 0);
          assert.isFalse(probeAttemptedOnDeadTunnel);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect.each([
    { exits: false, scenario: "runs SSH forward startup and pairing concurrently" },
    { exits: true, scenario: "rejects a ready SSH forward that exits during pairing" },
  ])("$scenario", ({ exits }) =>
    Effect.gen(function* () {
      const tunnelStarted = yield* Deferred.make<void>();
      const pairingStarted = yield* Deferred.make<void>();
      const releaseForward = yield* Deferred.make<void>();
      const releasePairing = yield* Deferred.make<void>();
      const forwardExited = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = commandArgs(command);
          if (args.includes("-N")) {
            yield* Deferred.succeed(tunnelStarted, undefined);
            return {
              ...makeRunningProcess(() => undefined),
              exitCode: Deferred.await(forwardExited).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(255)),
              ),
              isRunning: Deferred.isDone(forwardExited).pipe(Effect.map((done) => !done)),
            };
          }
          if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          }
          if (args.includes("sh")) {
            yield* Deferred.succeed(pairingStarted, undefined);
            const proc = makeSuccessfulProcess('{"credential":"parallel-token"}\n');
            return {
              ...proc,
              exitCode: Deferred.await(releasePairing).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }
          return makeSuccessfulProcess("");
        }),
      );
      const httpClient = HttpClient.make((request) =>
        Deferred.await(releaseForward).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        Layer.succeed(ServerDownloadsPublished, true),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const fiber = yield* Effect.forkChild(
          manager.ensureEnvironment(target, { issuePairingToken: true }).pipe(Effect.result),
        );
        // Both SSH operations must reach started state before either is released.
        yield* Deferred.await(tunnelStarted);
        yield* Deferred.await(pairingStarted);
        yield* Deferred.succeed(releaseForward, undefined);
        yield* TestClock.adjust("1 millis");
        if (exits) yield* Deferred.succeed(forwardExited, undefined);
        yield* Deferred.succeed(releasePairing, undefined);
        const result = yield* Fiber.join(fiber);
        if (exits) {
          assert.strictEqual(Result.isFailure(result) && result.failure._tag, "SshReadinessError");
        } else {
          assert.strictEqual(
            Result.isSuccess(result) && result.success.pairingToken,
            "parallel-token",
          );
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );
});

// On macOS, Node can bind 127.0.0.1:<port> while another process (such as the
// desktop app with network access on) listens on *:<port>. Linux refuses that
// bind unless both sockets set SO_REUSEPORT, so on Linux the preload adds it to
// the picker's probe and the holder sets it too. macOS needs neither.
const MACOS_BIND_PRELOAD = `const net = require("node:net");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, host, callback) {
  if (typeof port !== "number" || typeof host !== "string") return listen.apply(this, arguments);
  return listen.call(this, { port, host, reusePort: true }, callback);
};
`;

describe("remote port picker", () => {
  const hostPlatform = HostProcess.Platform.defaultValue();
  const linuxHost = hostPlatform === "linux";
  const windowsHost = hostPlatform === "win32";

  const holdWildcardPort = Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const server = NodeNet.createServer((socket) => socket.destroy());
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen({ port: 0, host: "0.0.0.0", reusePort: linuxHost }, () =>
        resume(Effect.succeed(server)),
      );
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );

  it.effect.skipIf(windowsHost)("skips a port another server answers on loopback", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pick-port-" });
      yield* fs.writeFileString(`${root}/preload.cjs`, MACOS_BIND_PRELOAD);
      yield* fs.writeFileString(`${root}/pick-port.cjs`, SshTunnel.REMOTE_PICK_PORT_SCRIPT);
      const holder = yield* holdWildcardPort;
      const heldPort = (holder.address() as NodeNet.AddressInfo).port;

      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [
          ...(linuxHost ? ["--require", `${root}/preload.cjs`] : []),
          `${root}/pick-port.cjs`,
          "",
          String(heldPort),
          "20",
        ]),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (acc, chunk) => acc + chunk,
            ),
          ),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(exitCode, 0);
      const picked = Number(stdout);
      assert.isAbove(picked, heldPort);
      assert.isBelow(picked, heldPort + 20);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("redacts secrets in tunnel exit stderr and remote log tails", () => {
    const logged: Array<string> = [];
    const secretProxyPass = "s3cr3tTunnelProxyPass99";
    const secretBearer = "tok_tunnel_secret_987654321";
    const secretLogToken = "pairing_secret_from_remote_log";
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        if (args.includes("-G")) return makeSuccessfulProcess("");
        if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }
        if (args.includes("-N")) {
          return {
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(
              new TextEncoder().encode(
                `Proxy https://alice:${secretProxyPass}@proxy.example.com rejected Bearer ${secretBearer}\n`,
              ),
            ),
          };
        }
        return makeSuccessfulProcess(
          `Server started\nToken: ${secretLogToken}\nhttps://host.example.com/#token=${secretLogToken}\n`,
        );
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      Layer.succeed(ServerDownloadsPublished, true),
      Logger.layer([
        Logger.make((options) => {
          logged.push(JSON.stringify(options.message));
        }),
      ]),
    );
    return Effect.gen(function* () {
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const error = yield* manager
        .ensureEnvironment({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "dev",
          port: 2222,
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, SshCommandError);
      const combined = `${error.message}\n${error.stderr}\n${logged.join("\n")}`;
      assert.notInclude(combined, secretProxyPass);
      assert.notInclude(combined, secretBearer);
      assert.notInclude(combined, secretLogToken);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});

// Runs a generated script with an isolated HOME, as an SSH remote would.
const runScript = (
  home: string,
  args: ReadonlyArray<string>,
  options?: { readonly pathPrefix?: string; readonly exactPath?: string },
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const basePath = process.env.PATH ?? "";
    const envPath =
      options?.exactPath !== undefined
        ? options.exactPath
        : options?.pathPrefix !== undefined
          ? `${options.pathPrefix}:${basePath}`
          : basePath;
    const child = yield* spawner.spawn(
      ChildProcess.make("sh", args, {
        env: { PATH: envPath, HOME: home },
        extendEnv: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (acc, chunk) => acc + chunk,
          ),
        ),
        child.stderr.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (acc, chunk) => acc + chunk,
          ),
        ),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode };
  });

// The archive runner is generated shell; string assertions cannot prove the
// lock, redirect guard, or independent publisher verification work end to end.
// Run the real production script offline against disposable fake assets served
// by an explicit fake `curl` transport on PATH (no network, no file:// fallback).
describe("archive runner script", () => {
  const hostPlatform = HostProcess.Platform.defaultValue();
  const hostArch = HostProcess.Architecture.defaultValue();
  const windowsHost = hostPlatform === "win32";
  const archiveVersion = "1.2.3-preview.20260911.4";
  const platformKey =
    `${hostPlatform === "darwin" ? "darwin" : "linux"}-${hostArch === "arm64" ? "arm64" : "x64"}` as const;
  const archiveName = `t3-${archiveVersion}-${platformKey}.tar.gz`;
  const githubMetadataUrl = `https://api.github.com/repos/SSHdotCodes/sshcode/releases/tags/v${archiveVersion}`;

  const runRunner = (home: string, runner: string, fakeBin: string) =>
    runScript(home, [runner, "--version"], { pathPrefix: fakeBin });

  interface FakeCurlRoute {
    readonly url: string;
    readonly status: number;
    readonly location?: string;
    readonly bodyPath?: string;
  }

  // Installs a disposable fake `curl` in `<root>/bin/curl` that verifies the
  // hardened flags (`--proto =https`, `--max-redirs 0`), logs every requested
  // URL, and serves local fixture files or synthetic HTTP redirects.
  const writeFakeCurl = Effect.fn("writeFakeCurl")(function* (
    root: string,
    routes: ReadonlyArray<FakeCurlRoute>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const binDir = `${root}/bin`;
    const routesFile = `${root}/fake-curl-routes.tsv`;
    const logFile = `${root}/fake-curl-requests.log`;
    yield* fs.makeDirectory(binDir, { recursive: true });
    yield* fs.writeFileString(
      routesFile,
      `${routes
        .map(
          (route) =>
            `${route.url}\t${route.status}\t${route.location ?? ""}\t${route.bodyPath ?? ""}`,
        )
        .join("\n")}\n`,
    );
    yield* fs.writeFileString(logFile, "");
    const curlPath = `${binDir}/curl`;
    const curlScript = `#!/bin/sh
set -eu
SAW_PROTO=0
SAW_MAX_REDIRS=0
HDR_FILE=""
OUT_FILE=""
URL=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --proto)
      if [ "$2" = "=https" ]; then SAW_PROTO=1; fi
      shift 2
      ;;
    --max-redirs)
      if [ "$2" = "0" ]; then SAW_MAX_REDIRS=1; fi
      shift 2
      ;;
    -D)
      HDR_FILE="$2"
      shift 2
      ;;
    -o)
      OUT_FILE="$2"
      shift 2
      ;;
    -H | -w | --connect-timeout | --max-time)
      shift 2
      ;;
    -*)
      shift 1
      ;;
    *)
      URL="$1"
      shift 1
      ;;
  esac
done
if [ "$SAW_PROTO" -ne 1 ] || [ "$SAW_MAX_REDIRS" -ne 1 ]; then
  printf 'fake curl missing --proto =https or --max-redirs 0\\n' >&2
  exit 99
fi
printf '%s\\n' "$URL" >> '${logFile}'
MATCH="$(awk -F '\\t' -v target="$URL" '$1 == target { print $2 "\\t" $3 "\\t" $4; found=1; exit } END { if (!found) exit 1 }' '${routesFile}' || true)"
if [ -z "$MATCH" ]; then
  if [ -n "$HDR_FILE" ]; then printf 'HTTP/1.1 404 Not Found\\r\\n\\r\\n' > "$HDR_FILE"; fi
  if [ -n "$OUT_FILE" ]; then : > "$OUT_FILE"; fi
  printf '404'
  exit 0
fi
STATUS="$(printf '%s' "$MATCH" | cut -f1)"
LOC="$(printf '%s' "$MATCH" | cut -f2)"
BODY="$(printf '%s' "$MATCH" | cut -f3)"
if [ -n "$HDR_FILE" ]; then
  {
    printf 'HTTP/1.1 %s Mock\\r\\n' "$STATUS"
    if [ -n "$LOC" ]; then printf 'Location: %s\\r\\n' "$LOC"; fi
    printf '\\r\\n'
  } > "$HDR_FILE"
fi
if [ -n "$OUT_FILE" ]; then
  if [ -n "$BODY" ] && [ -f "$BODY" ]; then cp "$BODY" "$OUT_FILE"
  else : > "$OUT_FILE"
  fi
fi
printf '%s' "$STATUS"
`;
    yield* fs.writeFileString(curlPath, curlScript);
    yield* fs.chmod(curlPath, 0o755);
    return { binDir, logFile };
  });

  // A fake "executable" that answers --version, packed the way the release
  // workflow packs the real archive: one top-level directory named after the
  // stem, checksummed in SHA256SUMS, plus an independent publisher metadata file.
  const makeFixtureAssets = Effect.fn("makeFixtureAssets")(function* (
    root: string,
    options?: {
      readonly executableBody?: string;
      readonly subdir?: string;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const stem = `t3-${archiveVersion}-${platformKey}`;
    const subdir = options?.subdir ?? "mirror";
    const stage = `${root}/stage-${subdir}/${stem}`;
    const release = `${root}/${subdir}/v${archiveVersion}`;
    const exeBody = options?.executableBody ?? `#!/bin/sh\necho t3 v${archiveVersion}\n`;
    yield* fs.makeDirectory(stage, { recursive: true });
    yield* fs.makeDirectory(release, { recursive: true });
    yield* fs.writeFileString(`${stage}/sshcode`, exeBody);
    yield* fs.chmod(`${stage}/sshcode`, 0o755);
    const script = [
      "set -eu",
      `tar -czf '${release}/${stem}.tar.gz' -C '${root}/stage-${subdir}' '${stem}'`,
      `cd '${release}' && (sha256sum '${stem}.tar.gz' 2>/dev/null || shasum -a 256 '${stem}.tar.gz') > SHA256SUMS`,
    ].join("\n");
    const child = yield* spawner.spawn(ChildProcess.make("sh", ["-c", script]));
    assert.equal(Number(yield* child.exitCode), 0);
    const archivePath = `${release}/${stem}.tar.gz`;
    const checksumsPath = `${release}/SHA256SUMS`;
    const archiveSha256 = NodeCrypto.createHash("sha256")
      .update(yield* fs.readFile(archivePath))
      .digest("hex");
    const checksumsSha256 = NodeCrypto.createHash("sha256")
      .update(yield* fs.readFile(checksumsPath))
      .digest("hex");
    const metadataPath = `${release}/release.json`;
    yield* fs.writeFileString(
      metadataPath,
      JSON.stringify({
        tag_name: `v${archiveVersion}`,
        draft: false,
        body: `Release notes with \\u0041 escape and decoy JSON: {"name":"${archiveName}","digest":"sha256:${"0".repeat(64)}"}`,
        assets: [
          {
            // Reverse key order + nested uploader decoy prove the POSIX awk JSON
            // parser tracks object depth and does not depend on field order.
            digest: `sha256:${archiveSha256}`,
            uploader: {
              name: archiveName,
              digest: `sha256:${"f".repeat(64)}`,
            },
            name: archiveName,
          },
          {
            name: "SHA256SUMS",
            digest: `sha256:${checksumsSha256}`,
          },
        ],
      }),
    );
    return { archivePath, checksumsPath, metadataPath, archiveSha256, checksumsSha256 };
  });

  it.effect.skipIf(windowsHost)(
    "installs once when several launches race, and reclaims stale locks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-runner-" });
        const releaseBaseUrl = "https://mirror.example/t3";
        const assets = yield* makeFixtureAssets(root);
        const { binDir } = yield* writeFakeCurl(root, [
          {
            url: `${releaseBaseUrl}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: assets.checksumsPath,
          },
          {
            url: `${releaseBaseUrl}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: assets.archivePath,
          },
          {
            url: githubMetadataUrl,
            status: 200,
            bodyPath: assets.metadataPath,
          },
        ]);
        const runner = `${root}/run-t3.sh`;
        yield* fs.writeFileString(
          runner,
          SshTunnel.buildRemoteT3RunnerScript({ archiveVersion, releaseBaseUrl }),
        );
        const home = `${root}/home`;
        yield* fs.makeDirectory(home, { recursive: true });

        const results = yield* Effect.all(
          [
            runRunner(home, runner, binDir),
            runRunner(home, runner, binDir),
            runRunner(home, runner, binDir),
          ],
          { concurrency: "unbounded" },
        );
        for (const result of results) {
          assert.equal(result.exitCode, 0, result.stderr);
          assert.include(result.stdout, `t3 v${archiveVersion}`);
        }
        const versionsDir = `${home}/.sshcode/runtime/versions`;
        assert.deepEqual(yield* fs.readDirectory(versionsDir), [archiveVersion]);
        assert.equal(
          (yield* fs.readFileString(`${versionsDir}/${archiveVersion}/.install-complete`)).trim(),
          archiveVersion,
        );

        // Several waiters can observe the same dead owner. Only one may
        // reclaim it; the others must leave the replacement lock alone.
        const lock = `${versionsDir}/.${archiveVersion}.install.lock`;
        yield* fs.remove(`${versionsDir}/${archiveVersion}`, { recursive: true });
        yield* fs.makeDirectory(lock);
        yield* fs.writeFileString(`${lock}/pid`, "999999\n");
        const afterDead = yield* Effect.all(
          [
            runRunner(home, runner, binDir),
            runRunner(home, runner, binDir),
            runRunner(home, runner, binDir),
          ],
          { concurrency: "unbounded" },
        );
        for (const result of afterDead) {
          assert.equal(result.exitCode, 0, result.stderr);
          assert.include(result.stdout, `t3 v${archiveVersion}`);
        }

        yield* fs.remove(`${versionsDir}/${archiveVersion}`, { recursive: true });
        yield* fs.makeDirectory(lock);
        const afterUnowned = yield* runRunner(home, runner, binDir);
        assert.equal(afterUnowned.exitCode, 0, afterUnowned.stderr);
        assert.isFalse(yield* fs.exists(lock));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "follows official GitHub CDN redirects and fails closed on protocol downgrades or cross-origin mirror redirects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-redirects-" });
        const assets = yield* makeFixtureAssets(root);
        const officialBase = "https://github.com/SSHdotCodes/sshcode/releases/download";
        const cdnArchiveUrl = `https://objects.githubusercontent.com/assets/${archiveName}?sig=ok`;

        // Official GitHub origin -> objects.githubusercontent.com succeeds.
        const okCurl = yield* writeFakeCurl(root, [
          {
            url: `${officialBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: assets.checksumsPath,
          },
          {
            url: githubMetadataUrl,
            status: 200,
            bodyPath: assets.metadataPath,
          },
          {
            url: `${officialBase}/v${archiveVersion}/${archiveName}`,
            status: 302,
            location: cdnArchiveUrl,
          },
          {
            url: cdnArchiveUrl,
            status: 200,
            bodyPath: assets.archivePath,
          },
        ]);
        const officialRunner = `${root}/run-official.sh`;
        yield* fs.writeFileString(
          officialRunner,
          SshTunnel.buildRemoteT3RunnerScript({ archiveVersion }),
        );
        const okHome = `${root}/home-ok`;
        yield* fs.makeDirectory(okHome, { recursive: true });
        const okResult = yield* runRunner(okHome, officialRunner, okCurl.binDir);
        assert.equal(okResult.exitCode, 0, okResult.stderr);
        assert.include(okResult.stdout, `t3 v${archiveVersion}`);
        assert.include(yield* fs.readFileString(okCurl.logFile), cdnArchiveUrl);

        // HTTPS -> HTTP downgrade fails closed without fetching the http:// URL.
        const downgradeRoot = `${root}/downgrade`;
        yield* fs.makeDirectory(downgradeRoot, { recursive: true });
        const downgradeCurl = yield* writeFakeCurl(downgradeRoot, [
          {
            url: `${officialBase}/v${archiveVersion}/SHA256SUMS`,
            status: 302,
            location: `http://objects.githubusercontent.com/assets/SHA256SUMS`,
          },
        ]);
        const downgradeHome = `${downgradeRoot}/home`;
        yield* fs.makeDirectory(downgradeHome, { recursive: true });
        const downgradeResult = yield* runRunner(
          downgradeHome,
          officialRunner,
          downgradeCurl.binDir,
        );
        assert.notEqual(downgradeResult.exitCode, 0);
        assert.notInclude(
          yield* fs.readFileString(downgradeCurl.logFile),
          "http://objects.githubusercontent.com",
        );

        // Custom HTTPS mirror -> cross-origin redirect fails closed.
        const mirrorRoot = `${root}/mirror-cross`;
        yield* fs.makeDirectory(mirrorRoot, { recursive: true });
        const mirrorCurl = yield* writeFakeCurl(mirrorRoot, [
          {
            url: `https://mirror.example/t3/v${archiveVersion}/SHA256SUMS`,
            status: 302,
            location: `https://evil.example/SHA256SUMS`,
          },
        ]);
        const mirrorRunner = `${mirrorRoot}/run-mirror.sh`;
        yield* fs.writeFileString(
          mirrorRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: "https://mirror.example/t3",
          }),
        );
        const mirrorHome = `${mirrorRoot}/home`;
        yield* fs.makeDirectory(mirrorHome, { recursive: true });
        const mirrorResult = yield* runRunner(mirrorHome, mirrorRunner, mirrorCurl.binDir);
        assert.notEqual(mirrorResult.exitCode, 0);
        assert.include(mirrorResult.stderr, "Refusing unsafe release URL");
        assert.notInclude(yield* fs.readFileString(mirrorCurl.logFile), "https://evil.example");
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "rejects tampered mirror archives and supports offline pinned digests and Ed25519 signatures",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-trust-" });
        const good = yield* makeFixtureAssets(root, { subdir: "good" });
        const tampered = yield* makeFixtureAssets(root, {
          subdir: "tampered",
          executableBody: "#!/bin/sh\necho tampered\n",
        });
        const mirrorBase = "https://mirror.example/t3";

        // 1. Tampered mirror with self-consistent SHA256SUMS fails closed against
        // independent GitHub publisher metadata before downloading the archive.
        const tamperRoot = `${root}/tamper-case`;
        yield* fs.makeDirectory(tamperRoot, { recursive: true });
        const tamperCurl = yield* writeFakeCurl(tamperRoot, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: tampered.checksumsPath,
          },
          {
            url: githubMetadataUrl,
            status: 200,
            bodyPath: good.metadataPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: tampered.archivePath,
          },
        ]);
        const defaultRunner = `${tamperRoot}/run-default.sh`;
        yield* fs.writeFileString(
          defaultRunner,
          SshTunnel.buildRemoteT3RunnerScript({ archiveVersion, releaseBaseUrl: mirrorBase }),
        );
        const tamperHome = `${tamperRoot}/home`;
        yield* fs.makeDirectory(tamperHome, { recursive: true });
        const tamperResult = yield* runRunner(tamperHome, defaultRunner, tamperCurl.binDir);
        assert.notEqual(tamperResult.exitCode, 0);
        assert.notInclude(
          yield* fs.readFileString(tamperCurl.logFile),
          `${mirrorBase}/v${archiveVersion}/${archiveName}`,
        );
        assert.isFalse(
          yield* fs.exists(`${tamperHome}/.sshcode/runtime/versions/${archiveVersion}/sshcode`),
        );

        // 2. Offline pinned digest succeeds without contacting api.github.com.
        const pinRoot = `${root}/pin-case`;
        yield* fs.makeDirectory(pinRoot, { recursive: true });
        const pinCurl = yield* writeFakeCurl(pinRoot, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: good.checksumsPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: good.archivePath,
          },
        ]);
        const pinRunner = `${pinRoot}/run-pin.sh`;
        yield* fs.writeFileString(
          pinRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: mirrorBase,
            trustedArchiveDigests: { [platformKey]: good.archiveSha256 },
          }),
        );
        const pinHome = `${pinRoot}/home`;
        yield* fs.makeDirectory(pinHome, { recursive: true });
        const pinResult = yield* runRunner(pinHome, pinRunner, pinCurl.binDir);
        assert.equal(pinResult.exitCode, 0, pinResult.stderr);
        assert.include(pinResult.stdout, `t3 v${archiveVersion}`);
        assert.notInclude(yield* fs.readFileString(pinCurl.logFile), "api.github.com");

        // 3. Offline Ed25519 signature over SHA256SUMS verifies with trusted key and
        // rejects an untrusted signing key without contacting api.github.com.
        const trusted = NodeCrypto.generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const untrusted = NodeCrypto.generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const sumsBytes = yield* fs.readFile(good.checksumsPath);
        const goodSigPath = `${root}/good-SHA256SUMS.sig`;
        const badSigPath = `${root}/bad-SHA256SUMS.sig`;
        yield* fs.writeFileString(
          goodSigPath,
          `${Buffer.from(NodeCrypto.sign(null, sumsBytes, trusted.privateKey)).toString("base64")}\n`,
        );
        yield* fs.writeFileString(
          badSigPath,
          `${Buffer.from(NodeCrypto.sign(null, sumsBytes, untrusted.privateKey)).toString("base64")}\n`,
        );

        const sigOkRoot = `${root}/sig-ok`;
        yield* fs.makeDirectory(sigOkRoot, { recursive: true });
        const sigOkCurl = yield* writeFakeCurl(sigOkRoot, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: good.checksumsPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS.sig`,
            status: 200,
            bodyPath: goodSigPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: good.archivePath,
          },
        ]);
        const sigRunner = `${sigOkRoot}/run-sig.sh`;
        yield* fs.writeFileString(
          sigRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: mirrorBase,
            trustedPublicKeys: [trusted.publicKey],
          }),
        );
        const sigOkHome = `${sigOkRoot}/home`;
        yield* fs.makeDirectory(sigOkHome, { recursive: true });
        const sigOkResult = yield* runRunner(sigOkHome, sigRunner, sigOkCurl.binDir);
        assert.equal(sigOkResult.exitCode, 0, sigOkResult.stderr);
        assert.include(sigOkResult.stdout, `t3 v${archiveVersion}`);
        assert.notInclude(yield* fs.readFileString(sigOkCurl.logFile), "api.github.com");

        const sigBadRoot = `${root}/sig-bad`;
        yield* fs.makeDirectory(sigBadRoot, { recursive: true });
        const sigBadCurl = yield* writeFakeCurl(sigBadRoot, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: good.checksumsPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS.sig`,
            status: 200,
            bodyPath: badSigPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: good.archivePath,
          },
        ]);
        const sigBadHome = `${sigBadRoot}/home`;
        yield* fs.makeDirectory(sigBadHome, { recursive: true });
        const sigBadResult = yield* runRunner(sigBadHome, sigRunner, sigBadCurl.binDir);
        assert.notEqual(sigBadResult.exitCode, 0);
        assert.include(sigBadResult.stderr, "Signature verification failed");
        assert.notInclude(
          yield* fs.readFileString(sigBadCurl.logFile),
          `${mirrorBase}/v${archiveVersion}/${archiveName}`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "runs awk checksum and GitHub metadata verification across available local awk variants",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-awk-" });
        const assets = yield* makeFixtureAssets(root);
        const mirrorBase = "https://mirror.example/t3";
        const candidates: Array<{ readonly name: string; readonly wrapper: string }> = [];
        for (const candidate of [
          { name: "system", path: "/usr/bin/awk", exec: 'exec /usr/bin/awk "$@"' },
          { name: "gawk", path: "/usr/bin/gawk", exec: 'exec /usr/bin/gawk "$@"' },
          { name: "mawk", path: "/usr/bin/mawk", exec: 'exec /usr/bin/mawk "$@"' },
          { name: "busybox-awk", path: "/usr/bin/busybox", exec: 'exec /usr/bin/busybox awk "$@"' },
        ]) {
          if (yield* fs.exists(candidate.path)) {
            candidates.push({ name: candidate.name, wrapper: candidate.exec });
          }
        }
        assert.isAbove(candidates.length, 0, "expected at least one local awk implementation");

        const runner = `${root}/run-t3.sh`;
        yield* fs.writeFileString(
          runner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: mirrorBase,
            env: {},
          }),
        );

        for (const variant of candidates) {
          const variantRoot = `${root}/${variant.name}`;
          yield* fs.makeDirectory(variantRoot, { recursive: true });
          const fakeCurl = yield* writeFakeCurl(variantRoot, [
            {
              url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
              status: 200,
              bodyPath: assets.checksumsPath,
            },
            {
              url: githubMetadataUrl,
              status: 200,
              bodyPath: assets.metadataPath,
            },
            {
              url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
              status: 200,
              bodyPath: assets.archivePath,
            },
          ]);
          const awkShim = `${fakeCurl.binDir}/awk`;
          yield* fs.writeFileString(awkShim, `#!/bin/sh\n${variant.wrapper}\n`);
          yield* fs.chmod(awkShim, 0o755);

          const home = `${variantRoot}/home`;
          yield* fs.makeDirectory(home, { recursive: true });
          const result = yield* runRunner(home, runner, fakeCurl.binDir);
          assert.equal(result.exitCode, 0, `${variant.name}: ${result.stderr}`);
          assert.include(result.stdout, `t3 v${archiveVersion}`);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "flows operator env pins for Desktop SSH offline HTTPS mirrors and reports legacy OpenSSL clearly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-env-pins-" });
        const assets = yield* makeFixtureAssets(root);
        const mirrorBase = "https://airgap.example/t3";

        // Desktop SSH passes `{ archiveVersion }` only; operator env supplies mirror + pin.
        for (const pinValue of [
          assets.archiveSha256,
          `win32-x64=${"d".repeat(64)},${platformKey}=${assets.archiveSha256}`,
        ]) {
          const caseDir = `${root}/pin-${pinValue.length}`;
          yield* fs.makeDirectory(caseDir, { recursive: true });
          const fakeCurl = yield* writeFakeCurl(caseDir, [
            {
              url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
              status: 200,
              bodyPath: assets.checksumsPath,
            },
            {
              url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
              status: 200,
              bodyPath: assets.archivePath,
            },
          ]);
          const runner = `${caseDir}/run-desktop-ssh.sh`;
          yield* fs.writeFileString(
            runner,
            SshTunnel.buildRemoteT3RunnerScript({
              archiveVersion,
              env: {
                T3CODE_RELEASE_BASE_URL: mirrorBase,
                T3CODE_RELEASE_ARCHIVE_SHA256: pinValue,
              },
            }),
          );
          const home = `${caseDir}/home`;
          yield* fs.makeDirectory(home, { recursive: true });
          const result = yield* runRunner(home, runner, fakeCurl.binDir);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.include(result.stdout, `t3 v${archiveVersion}`);
          assert.notInclude(yield* fs.readFileString(fakeCurl.logFile), "api.github.com");
        }

        // Legacy OpenSSL without `-rawin` reports an actionable diagnostic rather than
        // a misleading signature mismatch.
        const trusted = NodeCrypto.generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const sigPath = `${root}/SHA256SUMS.sig`;
        const sumsBytes = yield* fs.readFile(assets.checksumsPath);
        yield* fs.writeFileString(
          sigPath,
          `${Buffer.from(NodeCrypto.sign(null, sumsBytes, trusted.privateKey)).toString("base64")}\n`,
        );
        const legacyDir = `${root}/legacy-openssl`;
        yield* fs.makeDirectory(legacyDir, { recursive: true });
        const legacyCurl = yield* writeFakeCurl(legacyDir, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: assets.checksumsPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS.sig`,
            status: 200,
            bodyPath: sigPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 200,
            bodyPath: assets.archivePath,
          },
        ]);
        const fakeOpenssl = `${legacyCurl.binDir}/openssl`;
        yield* fs.writeFileString(
          fakeOpenssl,
          '#!/bin/sh\nif [ "$1" = "pkeyutl" ]; then printf \'Usage: pkeyutl -verify\\n\' >&2; exit 0; fi\nexit 1\n',
        );
        yield* fs.chmod(fakeOpenssl, 0o755);
        const sigEnvRunner = `${legacyDir}/run-sig-env.sh`;
        yield* fs.writeFileString(
          sigEnvRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            env: {
              T3CODE_RELEASE_BASE_URL: mirrorBase,
              T3CODE_RELEASE_PUBLIC_KEY: trusted.publicKey.replaceAll("\n", "\\n"),
            },
          }),
        );
        const legacyHome = `${legacyDir}/home`;
        yield* fs.makeDirectory(legacyHome, { recursive: true });
        const legacyResult = yield* runRunner(legacyHome, sigEnvRunner, legacyCurl.binDir);
        assert.notEqual(legacyResult.exitCode, 0);
        assert.include(legacyResult.stderr, "OpenSSL 3+ required");
        assert.include(legacyResult.stderr, "T3CODE_RELEASE_ARCHIVE_SHA256");
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "handles relative mirror redirects, rejects metadata redirects and loops, and enforces wget HTTPS flags",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-edge-http-" });
        const assets = yield* makeFixtureAssets(root);
        const mirrorBase = "https://mirror.example/t3";

        // 1. Relative Location on custom HTTPS mirror succeeds.
        const relDir = `${root}/rel-redir`;
        yield* fs.makeDirectory(relDir, { recursive: true });
        const relCurl = yield* writeFakeCurl(relDir, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: assets.checksumsPath,
          },
          {
            url: `${mirrorBase}/v${archiveVersion}/${archiveName}`,
            status: 302,
            location: `/cdn/${archiveName}`,
          },
          {
            url: `https://mirror.example/cdn/${archiveName}`,
            status: 200,
            bodyPath: assets.archivePath,
          },
        ]);
        const pinnedRunner = `${root}/run-pinned.sh`;
        yield* fs.writeFileString(
          pinnedRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: mirrorBase,
            trustedArchiveDigests: { [platformKey]: assets.archiveSha256 },
            env: {},
          }),
        );
        const relHome = `${relDir}/home`;
        yield* fs.makeDirectory(relHome, { recursive: true });
        const relResult = yield* runRunner(relHome, pinnedRunner, relCurl.binDir);
        assert.equal(relResult.exitCode, 0, relResult.stderr);
        assert.include(
          yield* fs.readFileString(relCurl.logFile),
          `https://mirror.example/cdn/${archiveName}`,
        );

        // 2. Metadata redirect to untrusted origin fails closed without following it.
        const metaDir = `${root}/meta-redir`;
        yield* fs.makeDirectory(metaDir, { recursive: true });
        const metaCurl = yield* writeFakeCurl(metaDir, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 200,
            bodyPath: assets.checksumsPath,
          },
          {
            url: githubMetadataUrl,
            status: 302,
            location: "https://evil.example/release.json",
          },
        ]);
        const metaRunner = `${metaDir}/run-meta.sh`;
        yield* fs.writeFileString(
          metaRunner,
          SshTunnel.buildRemoteT3RunnerScript({
            archiveVersion,
            releaseBaseUrl: mirrorBase,
            env: {},
          }),
        );
        const metaHome = `${metaDir}/home`;
        yield* fs.makeDirectory(metaHome, { recursive: true });
        const metaResult = yield* runRunner(metaHome, metaRunner, metaCurl.binDir);
        assert.notEqual(metaResult.exitCode, 0);
        assert.include(metaResult.stderr, "Refusing unsafe release URL");
        assert.notInclude(yield* fs.readFileString(metaCurl.logFile), "https://evil.example");

        // 3. Redirect loop (>5 hops) fails closed.
        const loopDir = `${root}/loop-redir`;
        yield* fs.makeDirectory(loopDir, { recursive: true });
        const loopCurl = yield* writeFakeCurl(loopDir, [
          {
            url: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
            status: 302,
            location: `${mirrorBase}/v${archiveVersion}/SHA256SUMS`,
          },
        ]);
        const loopHome = `${loopDir}/home`;
        yield* fs.makeDirectory(loopHome, { recursive: true });
        const loopResult = yield* runRunner(loopHome, pinnedRunner, loopCurl.binDir);
        assert.notEqual(loopResult.exitCode, 0);
        assert.include(loopResult.stderr, "Too many redirects");

        // 4. wget fallback (no curl on PATH): GNU wget with --https-only succeeds,
        // minimal wget without --https-only fails closed.
        const wgetDir = `${root}/wget-only`;
        const wgetBin = `${wgetDir}/bin`;
        yield* fs.makeDirectory(wgetBin, { recursive: true });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tools = [
          "sh",
          "awk",
          "tr",
          "cut",
          "tar",
          "gzip",
          "mktemp",
          "mkdir",
          "rm",
          "mv",
          "cp",
          "cat",
          "chmod",
          "uname",
          "grep",
          "sha256sum",
          "shasum",
          "wc",
          "sleep",
          "rmdir",
        ];
        const linkScript = tools
          .map(
            (tool) =>
              `P="$(command -v ${tool} 2>/dev/null || true)"; if [ -n "$P" ]; then ln -sf "$P" '${wgetBin}/${tool}'; fi`,
          )
          .join("\n");
        const linkChild = yield* spawner.spawn(ChildProcess.make("sh", ["-c", linkScript]));
        assert.equal(Number(yield* linkChild.exitCode), 0);

        const wgetLog = `${wgetDir}/wget.log`;
        yield* fs.writeFileString(wgetLog, "");
        const gnuWget = `#!/bin/sh
set -eu
for arg in "$@"; do
  if [ "$arg" = "--help" ]; then
    printf 'GNU Wget mock --https-only --max-redirect=0\\n'
    exit 0
  fi
done
SAW_HTTPS=0
SAW_MAX=0
OUT=""
URL=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --https-only) SAW_HTTPS=1; shift ;;
    --max-redirect=0) SAW_MAX=1; shift ;;
    -O) OUT="$2"; shift 2 ;;
    -*) shift ;;
    *) URL="$1"; shift ;;
  esac
done
if [ "$SAW_HTTPS" -ne 1 ] || [ "$SAW_MAX" -ne 1 ]; then
  printf 'missing --https-only or --max-redirect=0\\n' >&2
  exit 99
fi
printf '%s\\n' "$URL" >> '${wgetLog}'
if [ "$URL" = "${mirrorBase}/v${archiveVersion}/SHA256SUMS" ]; then
  printf '  HTTP/1.1 200 OK\\r\\n' >&2
  cp '${assets.checksumsPath}' "$OUT"
  exit 0
fi
if [ "$URL" = "${mirrorBase}/v${archiveVersion}/${archiveName}" ]; then
  printf '  HTTP/1.1 302 Found\\r\\n  Location: /cdn/${archiveName}\\r\\n' >&2
  : > "$OUT"
  exit 8
fi
if [ "$URL" = "https://mirror.example/cdn/${archiveName}" ]; then
  printf '  HTTP/1.1 200 OK\\r\\n' >&2
  cp '${assets.archivePath}' "$OUT"
  exit 0
fi
printf '  HTTP/1.1 404 Not Found\\r\\n' >&2
exit 8
`;
        yield* fs.writeFileString(`${wgetBin}/wget`, gnuWget);
        yield* fs.chmod(`${wgetBin}/wget`, 0o755);
        const wgetOkHome = `${wgetDir}/home-ok`;
        yield* fs.makeDirectory(wgetOkHome, { recursive: true });
        const wgetOk = yield* runScript(wgetOkHome, [pinnedRunner, "--version"], {
          exactPath: wgetBin,
        });
        assert.equal(wgetOk.exitCode, 0, wgetOk.stderr);
        assert.include(wgetOk.stdout, `t3 v${archiveVersion}`);
        assert.include(
          yield* fs.readFileString(wgetLog),
          `https://mirror.example/cdn/${archiveName}`,
        );

        // Minimal wget without --https-only fails closed.
        yield* fs.writeFileString(
          `${wgetBin}/wget`,
          "#!/bin/sh\nprintf 'BusyBox wget minimal\\n'\nexit 0\n",
        );
        yield* fs.chmod(`${wgetBin}/wget`, 0o755);
        const wgetBadHome = `${wgetDir}/home-bad`;
        yield* fs.makeDirectory(wgetBadHome, { recursive: true });
        const wgetBad = yield* runScript(wgetBadHome, [pinnedRunner, "--version"], {
          exactPath: wgetBin,
        });
        assert.notEqual(wgetBad.exitCode, 0);
        assert.include(wgetBad.stderr, "GNU wget with --https-only");
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );
});

// Reuse decisions also live in generated shell. Drive the real launch script
// against a fake server that answers readiness probes and writes the default
// runtime file the way `sshcode serve` does.
describe("pairing script", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "replaces the runner a launch may be running instead of rewriting it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pairing-script-" });
        const home = `${root}/home`;
        const stateDir = `${home}/.sshcode/ssh-launch/test-state`;
        const fakeServer = `${root}/fake-t3.cjs`;
        const pairing = `${root}/pairing.sh`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(`${stateDir}/run-t3.sh`, "# runner in use\n");
        yield* fs.writeFileString(fakeServer, 'console.log(JSON.stringify({ pairing: "ok" }));\n');
        yield* fs.writeFileString(
          pairing,
          SshTunnel.buildRemotePairingScript("test-state", { nodeScriptPath: fakeServer }),
        );
        // A shell running the current runner keeps reading it through its open descriptor.
        const running = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.openSync(`${stateDir}/run-t3.sh`, "r")),
          (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
        );
        const result = yield* runScript(home, [pairing]);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.include(result.stdout, '{"pairing":"ok"}');
        assert.equal(NodeFS.readFileSync(running, "utf8"), "# runner in use\n");
        assert.deepEqual(yield* fs.readDirectory(stateDir), ["run-t3.sh"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("launch script", () => {
  const windowsHost = HostProcess.Platform.defaultValue() === "win32";
  const FAKE_SERVER = `const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
// --answer-once stalls every request after the first, like a busy server;
// --exit-after-answer exits right after the first answer.
const answerOnce = args.includes("--answer-once");
const exitAfterAnswer = args.includes("--exit-after-answer");
const truncateOnce = args.includes("--truncate-once");
// With this file a server takes a while to stop, and like the real one refuses a home in use.
if (fs.existsSync(path.join(flag("--base-dir"), "slow-stop"))) {
  const runtimeFile = path.join(flag("--base-dir"), "userdata", "server-runtime.json");
  if (fs.existsSync(runtimeFile)) {
    const { pid } = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    const { stdout } = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (stdout.trim() !== "" && !stdout.trim().startsWith("Z")) process.exit(75);
  }
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 3500));
}
let truncated = false;
let answered = false;
const server = http.createServer((_request, response) => {
  if (truncateOnce && !truncated) {
    truncated = true;
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
    return;
  }
  if (answerOnce && answered) return;
  if (truncateOnce) fs.writeFileSync(path.join(flag("--base-dir"), "ready-response"), "ok");
  answered = true;
  response.end("ok", () => {
    if (exitAfterAnswer) process.exit(0);
  });
});
server.listen(Number(flag("--port")), "127.0.0.1", () => {
  const port = server.address().port;
  const userdata = path.join(flag("--base-dir"), "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  fs.writeFileSync(
    path.join(userdata, "server-runtime.json"),
    JSON.stringify({ version: 1, pid: process.pid, port, origin: "http://127.0.0.1:" + port }),
  );
  console.log(port);
});
`;

  // The release archive's executable, as far as the launch script uses it.
  const FAKE_ARCHIVE_EXECUTABLE = (fakeServer: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const [command, helper, first] = process.argv.slice(2);
if (command === "serve") {
  process.argv.splice(1, 1, ${JSON.stringify(fakeServer)});
  require(${JSON.stringify(fakeServer)});
} else if (helper === "pick-port") {
  process.stdout.write(fs.readFileSync(first, "utf8").trim());
} else if (helper === "runtime-port") {
  const { pid, port } = JSON.parse(fs.readFileSync(first, "utf8"));
  process.kill(pid, 0);
  process.stdout.write(pid + " " + port);
} else if (helper === "wait-ready") {
  const probe = (left) =>
    http
      .get({ host: "127.0.0.1", port: Number(first) }, () => process.exit(0))
      .on("error", () => (left > 0 ? setTimeout(probe, 100, left - 1) : process.exit(1)));
  probe(50);
}
`;

  // Launched servers belong to nobody, and an ended one stays listed until the system collects it.
  // The launch script does not count that as running either.
  const isAlive = (pid: number) => !hasEnded(pid);

  const freeLoopbackPort = Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

  // Whether anything still accepts connections on the port. Unlike a PID
  // check, this cannot mistake an unreaped, exited server for a running one.
  const isListening = (port: number) =>
    Effect.callback<boolean>((resume) => {
      const socket = NodeNet.connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resume(Effect.succeed(true));
      });
      socket.once("error", () => resume(Effect.succeed(false)));
    });

  const launchResult = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1) ?? "");

  // Writes the launch script for a fake server into a temporary HOME. The
  // seeded remembered port keeps the test off the default 3773, which a live
  // T3 on this machine may own.
  const prepareLaunch = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-script-" });
    const home = `${root}/home`;
    const stateDir = `${home}/.sshcode/ssh-launch/test-state`;
    const fakeServer = `${root}/fake-t3.cjs`;
    const launch = `${root}/launch.sh`;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
    yield* fs.writeFileString(fakeServer, FAKE_SERVER);
    yield* fs.writeFileString(
      launch,
      SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: fakeServer }),
    );
    const readManagedPid = fs
      .readFileString(`${stateDir}/pid`)
      .pipe(Effect.map((pid) => Number(pid.trim())));
    // Launched servers outlive the script, so stop each PID the script
    // recorded, including one it recorded just before a failed assertion.
    // SIGKILL also ends a server a test left stopped.
    const launchedPids: Array<number> = [];
    yield* Effect.addFinalizer(() =>
      readManagedPid.pipe(
        Effect.map((pid) => [...launchedPids, pid]),
        Effect.orElseSucceed(() => launchedPids),
        Effect.map((pids) => {
          for (const pid of new Set(pids)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // It has ended by itself.
            }
          }
        }),
      ),
    );
    const runLaunchScript = runScript(home, [launch, "test-state"]);
    const runLaunch = runLaunchScript.pipe(
      Effect.map((result) => {
        assert.equal(result.exitCode, 0, result.stderr);
        return launchResult(result.stdout);
      }),
    );
    const launchManaged = Effect.gen(function* () {
      const launched = yield* runLaunch;
      const pid = yield* readManagedPid;
      launchedPids.push(pid);
      assert.equal(launched.serverKind, "managed");
      return { launched, pid };
    });
    // Starts a separate server on the default home, as a service would, and
    // returns the port it reports. An unreaped server runs under a parent that
    // never waits on it, so once it exits it lingers as a zombie.
    const startDefaultHomeServer = (
      flags: ReadonlyArray<string>,
      options?: { readonly unreaped?: boolean },
    ) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const args = [
          fakeServer,
          "serve",
          "--port",
          "0",
          "--base-dir",
          `${home}/.sshcode`,
          ...flags,
        ];
        const server = yield* spawner.spawn(
          options?.unreaped
            ? ChildProcess.make("sh", ["-c", 'node "$@" & exec sleep 600', "sh", ...args])
            : ChildProcess.make("node", args),
        );
        const port = yield* server.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
        );
        return Number(Option.getOrThrow(port));
      });
    // Put first on the PATH, it lets nothing be downloaded.
    const offline = `${home}/offline`;
    yield* fs.makeDirectory(offline, { recursive: true });
    yield* fs.writeFileString(`${offline}/curl`, "#!/bin/sh\nexit 6\n");
    yield* fs.chmod(`${offline}/curl`, 0o755);
    const useVersion = (archiveVersion: string) =>
      fs.writeFileString(launch, SshTunnel.buildRemoteLaunchScript({ archiveVersion }));
    // An installed archive: the fake server, and the helpers the launch script calls.
    const install = Effect.fnUntraced(function* (version: string) {
      const runtime = `${home}/.sshcode/runtime/versions/${version}`;
      yield* fs.makeDirectory(runtime, { recursive: true });
      yield* fs.writeFileString(`${runtime}/.install-complete`, `${version}\n`);
      yield* fs.writeFileString(`${runtime}/sshcode`, FAKE_ARCHIVE_EXECUTABLE(fakeServer));
      yield* fs.chmod(`${runtime}/sshcode`, 0o755);
    });
    return {
      home,
      stateDir,
      launch,
      readManagedPid,
      runLaunchScript,
      runLaunch,
      launchManaged,
      startDefaultHomeServer,
      install,
      useVersion,
      offline,
    };
  });

  // `t3 serve` prints an administrator's pairing code, which ends up in server.log.
  it.effect.skipIf(windowsHost)("keeps other users of the computer out of the server's log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, stateDir, launchManaged } = yield* prepareLaunch;
      yield* fs.chmod(stateDir, 0o755);
      yield* fs.writeFileString(`${stateDir}/server.log`, "old log\n");
      yield* fs.chmod(`${stateDir}/server.log`, 0o644);
      yield* launchManaged;
      assert.isTrue(yield* fs.exists(`${stateDir}/server.log`));
      assert.equal((yield* fs.stat(stateDir)).mode & 0o777, 0o700);
      assert.equal((yield* fs.stat(`${stateDir}/server.log`)).mode & 0o777, 0o600);

      // Pairing on a fresh state directory also creates it private from the start.
      const pairStateDir = `${home}/.sshcode/ssh-launch/pair-only-state`;
      const pairScript = `${home}/pair.sh`;
      const fakePairingRunner = `${home}/fake-pair.cjs`;
      yield* fs.writeFileString(
        fakePairingRunner,
        'console.log(JSON.stringify({ credential: "PAIRCODE123" }));\n',
      );
      yield* fs.writeFileString(
        pairScript,
        SshTunnel.buildRemotePairingScript("pair-only-state", {
          nodeScriptPath: fakePairingRunner,
        }),
      );
      const paired = yield* runScript(home, [pairScript]);
      assert.equal(paired.exitCode, 0, paired.stderr);
      assert.equal((yield* fs.stat(pairStateDir)).mode & 0o777, 0o700);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "leaves another program alone that got its old server's process number",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { home, stateDir, launch, readManagedPid, runLaunch } = yield* prepareLaunch;
        const other = yield* spawner.spawn(ChildProcess.make("sleep", ["600"]));
        // What a restart of the computer leaves behind.
        const recordOther = Effect.gen(function* () {
          yield* fs.writeFileString(`${stateDir}/pid`, `${other.pid}\n`);
          yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
        });

        yield* recordOther;
        const script = yield* fs.readFileString(launch);
        yield* fs.writeFileString(
          launch,
          script.replaceAll('wait_ready "60000"', 'wait_ready "5000"'),
        );
        assert.equal((yield* runLaunch).serverKind, "managed");
        assert.notEqual(yield* readManagedPid, Number(other.pid));
        assert.isTrue(yield* other.isRunning);
        process.kill(yield* readManagedPid, "SIGKILL");

        yield* recordOther;
        const stop = `${home}/stop.sh`;
        yield* fs.writeFileString(stop, SshTunnel.buildRemoteStopScript("test-state"));
        const stopped = yield* runScript(home, [stop]);
        assert.equal(stopped.exitCode, 0, stopped.stderr);
        assert.isTrue(yield* other.isRunning);
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "leaves an unrelated server process whose command contains 'serve' alone after PID reuse",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { home, stateDir } = yield* prepareLaunch;
        const unrelatedServer = yield* spawner.spawn(
          ChildProcess.make("sh", ["-c", "sleep 600", "vite", "serve", "--port", "3000"]),
        );
        yield* fs.writeFileString(`${stateDir}/pid`, `${unrelatedServer.pid}\n`);
        yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");

        const stop = `${home}/stop.sh`;
        yield* fs.writeFileString(stop, SshTunnel.buildRemoteStopScript("test-state"));
        const stopped = yield* runScript(home, [stop]);
        assert.equal(stopped.exitCode, 0, stopped.stderr);
        assert.isTrue(yield* unrelatedServer.isRunning);
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)("retries a truncated readiness reply in Node runner mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, runLaunch, startDefaultHomeServer } = yield* prepareLaunch;
      const port = yield* startDefaultHomeServer(["--truncate-once"]);
      assert.deepEqual(yield* runLaunch, { remotePort: port, serverKind: "external" });
      assert.isTrue(yield* fs.exists(`${home}/.sshcode/ready-response`));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "reuses its own managed server and yields only to a different default-home server",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, readManagedPid, runLaunch, launchManaged, startDefaultHomeServer } =
          yield* prepareLaunch;
        const { launched, pid: managedPid } = yield* launchManaged;

        // The managed server wrote the default runtime file itself, so a
        // reconnect must keep it rather than stop it as an external server.
        assert.deepEqual(yield* runLaunch, launched);
        assert.equal(yield* readManagedPid, managedPid);
        assert.isTrue(isAlive(managedPid));

        // A remembered port that is stale must not hide our own server: the
        // runtime file names its port.
        yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
        assert.deepEqual(yield* runLaunch, launched);
        assert.equal(yield* readManagedPid, managedPid);
        assert.equal(
          (yield* fs.readFileString(`${stateDir}/port`)).trim(),
          `${launched.remotePort}`,
        );

        // A different server on the default home, such as a service, still
        // takes over from the managed one.
        const servicePort = yield* startDefaultHomeServer([]);
        assert.deepEqual(yield* runLaunch, {
          remotePort: servicePort,
          serverKind: "external",
        });
        assert.isFalse(yield* isListening(launched.remotePort));
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  // A stopped process keeps its listener but answers nothing, like a server
  // stuck in a long SQLite stall.
  it.effect.skipIf(windowsHost)(
    "waits for its busy managed server instead of replacing it",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { readManagedPid, runLaunch, launchManaged } = yield* prepareLaunch;
        const { launched, pid } = yield* launchManaged;

        // It resumes after the two 2-second probes that used to replace it.
        process.kill(pid, "SIGSTOP");
        yield* spawner.spawn(ChildProcess.make("sh", ["-c", `sleep 5; kill -CONT ${pid}`]));
        assert.deepEqual(yield* runLaunch, launched);
        assert.equal(yield* readManagedPid, pid);
        assert.isTrue(isAlive(pid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "fails without stopping a managed server that never becomes ready",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, launch, readManagedPid, runLaunchScript, launchManaged } =
          yield* prepareLaunch;
        const { launched, pid } = yield* launchManaged;

        // Shorten the one-minute readiness budget so the test stays fast.
        const script = yield* fs.readFileString(launch);
        assert.include(script, 'wait_ready "60000"');
        yield* fs.writeFileString(
          launch,
          script.replaceAll('wait_ready "60000"', 'wait_ready "1500"'),
        );
        process.kill(pid, "SIGSTOP");
        const result = yield* runLaunchScript;
        assert.equal(result.exitCode, 1, result.stdout);
        assert.include(result.stderr, "the server was left running");
        assert.isTrue(isAlive(pid));
        assert.equal(yield* readManagedPid, pid);
        assert.equal(
          (yield* fs.readFileString(`${stateDir}/port`)).trim(),
          `${launched.remotePort}`,
        );
        assert.equal((yield* fs.readFileString(`${stateDir}/managed`)).trim(), "managed");
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "fails fast instead of waiting out the readiness budget when a launched server exits on startup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-crash-" });
        const home = `${root}/home`;
        const stateDir = `${home}/.sshcode/ssh-launch/test-state`;
        const crashServer = `${root}/crash-t3.cjs`;
        const launch = `${root}/launch.sh`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
        yield* fs.writeFileString(
          crashServer,
          'console.error("fatal startup error"); process.exit(1);\n',
        );
        yield* fs.writeFileString(
          launch,
          SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: crashServer }).replaceAll(
            'wait_ready "60000"',
            'wait_ready "15000"',
          ),
        );
        const startedAt = process.hrtime.bigint();
        const result = yield* runScript(home, [launch, "test-state"]);
        const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        assert.equal(result.exitCode, 1, result.stdout);
        assert.include(result.stderr, "fatal startup error");
        assert.isBelow(elapsedMs, 5_000);
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.effect.skipIf(windowsHost)(
    "does not adopt another HTTP server on its port when the newly launched server exits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-stolen-" });
        const home = `${root}/home`;
        const stateDir = `${home}/.sshcode/ssh-launch/test-state`;
        const crashServer = `${root}/crash-t3.cjs`;
        const launch = `${root}/launch.sh`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(crashServer, 'console.error("EADDRINUSE"); process.exit(1);\n');

        // Another HTTP server owns the port after pick_port releases it. Wait
        // until the launched process has already exited before answering 200 so
        // this test exercises the exact post-crash adoption path deterministically.
        const other = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [
            "-e",
            `const fs = require("node:fs");
             const http = require("node:http");
             const { spawnSync } = require("node:child_process");
             const pidFile = ${JSON.stringify(`${stateDir}/pid`)};
             const isDead = (pid) => {
               try { process.kill(pid, 0); } catch (e) { return e && e.code === "ESRCH"; }
               try { return /\\) [ZX] /.test(fs.readFileSync("/proc/" + pid + "/stat", "utf8")); } catch {}
               const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
               return r.status === 0 && /^(?:Z|$)/.test((r.stdout || "").trim());
             };
             const s = http.createServer((_req, res) => {
               const poll = () => {
                 try {
                   const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
                   if (Number.isInteger(pid) && pid > 0 && isDead(pid)) {
                     res.end("other");
                     return;
                   }
                 } catch {}
                 setTimeout(poll, 10);
               };
               poll();
             });
             s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
          ]),
        );
        const stolenPort = Number(
          Option.getOrThrow(
            yield* other.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
          ),
        );
        const built = SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: crashServer });
        const script = built
          .replace('REMOTE_PORT="$(pick_port)" || true', `REMOTE_PORT="${stolenPort}"`)
          .replaceAll('wait_ready "60000"', 'wait_ready "5000"');
        assert.notEqual(script, built);
        yield* fs.writeFileString(launch, script);

        const result = yield* runScript(home, [launch, "test-state"]);
        assert.equal(result.exitCode, 1, result.stdout);
        assert.include(result.stderr, "EADDRINUSE");
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
        assert.isFalse(yield* fs.exists(`${stateDir}/port`));
        assert.isFalse(yield* fs.exists(`${stateDir}/managed`));
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.effect.skipIf(windowsHost)(
    "replaces a managed server that dies while waiting to become ready",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { launch, readManagedPid, runLaunch, launchManaged } = yield* prepareLaunch;
        const { pid } = yield* launchManaged;

        const script = yield* fs.readFileString(launch);
        yield* fs.writeFileString(
          launch,
          script.replaceAll('wait_ready "60000"', 'wait_ready "15000"'),
        );
        process.kill(pid, "SIGSTOP");
        yield* spawner.spawn(ChildProcess.make("sh", ["-c", `sleep 0.5; kill -KILL ${pid}`]));
        const replaced = yield* runLaunch;
        assert.equal(replaced.serverKind, "managed");
        const replacementPid = yield* readManagedPid;
        assert.notEqual(replacementPid, pid);
        assert.isTrue(isAlive(replacementPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  );

  it.effect.skipIf(windowsHost)(
    "still replaces its managed server when the runner changes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, readManagedPid, runLaunch, launchManaged } = yield* prepareLaunch;
        const { pid: previousPid } = yield* launchManaged;

        // A different runner on disk means the client updated: replace the server.
        yield* fs.writeFileString(`${stateDir}/run-t3.sh`, "# previous runner\n");
        assert.equal((yield* runLaunch).serverKind, "managed");
        const replacementPid = yield* readManagedPid;
        assert.notEqual(replacementPid, previousPid);
        assert.isFalse(isAlive(previousPid));
        assert.isTrue(isAlive(replacementPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "waits for the replaced server to end before it starts the new one on the same home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, stateDir, launch, readManagedPid, runLaunch, launchManaged } =
          yield* prepareLaunch;
        yield* fs.makeDirectory(`${home}/.sshcode`, { recursive: true });
        yield* fs.writeFileString(`${home}/.sshcode/slow-stop`, "");
        const { pid: previousPid } = yield* launchManaged;

        yield* fs.writeFileString(`${stateDir}/run-t3.sh`, "# previous runner\n");
        const script = yield* fs.readFileString(launch);
        yield* fs.writeFileString(
          launch,
          script.replaceAll('wait_ready "60000"', 'wait_ready "5000"'),
        );
        assert.equal((yield* runLaunch).serverKind, "managed");
        assert.isFalse(isAlive(previousPid));
        assert.isTrue(isAlive(yield* readManagedPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "still updates its managed server after the first download of the new version failed",
    () =>
      Effect.gen(function* () {
        const { home, launch, readManagedPid, launchManaged, install, useVersion, offline } =
          yield* prepareLaunch;

        yield* install("1.0.0");
        yield* useVersion("1.0.0");
        const { pid: previousPid } = yield* launchManaged;

        yield* useVersion("1.1.0");
        const failed = yield* runScript(home, [launch, "test-state"], { pathPrefix: offline });
        assert.notEqual(failed.exitCode, 0);
        assert.isTrue(isAlive(previousPid));

        yield* install("1.1.0");
        yield* launchManaged;
        assert.notEqual(yield* readManagedPid, previousPid);
        assert.isFalse(isAlive(previousPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "leaves the newer server of another computer running when an older version connects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {
          home,
          stateDir,
          launch,
          runLaunch,
          readManagedPid,
          launchManaged,
          install,
          useVersion,
          offline,
        } = yield* prepareLaunch;
        // Not installed here and nothing to download it with: the older one is not needed.
        yield* install("1.10.0");
        yield* useVersion("1.10.0");
        const { launched, pid } = yield* launchManaged;
        const runner = yield* fs.readFileString(`${stateDir}/run-t3.sh`);

        for (const older of ["1.9.3", "1.10.0-preview.20261224.1"]) {
          yield* useVersion(older);
          const result = yield* runScript(home, [launch, "test-state"], { pathPrefix: offline });
          assert.equal(result.exitCode, 0, result.stderr);
          assert.deepEqual(launchResult(result.stdout), launched);
          const pairing = `${home}/pairing.sh`;
          yield* fs.writeFileString(
            pairing,
            SshTunnel.buildRemotePairingScript("test-state", { archiveVersion: older }),
          );
          const paired = yield* runScript(home, [pairing]);
          assert.equal(paired.exitCode, 0, paired.stderr);
          assert.equal(yield* readManagedPid, pid);
          assert.isTrue(isAlive(pid));
          assert.equal(yield* fs.readFileString(`${stateDir}/run-t3.sh`), runner);
        }

        // Once that server is gone, the version that last wrote this home starts again.
        process.kill(pid, "SIGKILL");
        while (yield* isListening(launched.remotePort)) yield* Effect.yieldNow;
        assert.equal((yield* runLaunch).serverKind, "managed");
        assert.equal(yield* fs.readFileString(`${stateDir}/run-t3.sh`), runner);

        // A newer version still replaces it.
        const restarted = yield* readManagedPid;
        yield* install("1.10.1");
        yield* useVersion("1.10.1");
        yield* launchManaged;
        assert.isFalse(isAlive(restarted));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "goes back to its own version when the newer one cannot be started any more",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, stateDir, launch, launchManaged, install, useVersion, offline } =
          yield* prepareLaunch;
        yield* install("1.1.0");
        yield* useVersion("1.1.0");
        const { launched, pid } = yield* launchManaged;
        process.kill(pid, "SIGKILL");
        while (yield* isListening(launched.remotePort)) yield* Effect.yieldNow;
        yield* fs.remove(`${home}/.sshcode/runtime/versions/1.1.0`, { recursive: true });

        yield* install("1.0.0");
        yield* useVersion("1.0.0");
        const result = yield* runScript(home, [launch, "test-state"], { pathPrefix: offline });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.include(
          yield* fs.readFileString(`${stateDir}/run-t3.sh`),
          "T3_ARCHIVE_VERSION='1.0.0'",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "replaces a managed server that exited but was not reaped",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { home, stateDir, readManagedPid, runLaunch, launchManaged } = yield* prepareLaunch;
        const { launched, pid } = yield* launchManaged;
        process.kill(pid, "SIGKILL");

        // A crashed server whose parent never reaps it stays a zombie, which
        // kill -0 still reports. Its pid file and runtime record keep naming it.
        // A shell can reap the child between printing $! and exec'ing sleep.
        // Keep the parent in one synchronous turn so libuv cannot reap the child
        // until the test scope closes. No timing assumptions about shell startup.
        const parent = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [
            "-e",
            `const child = require("node:child_process").spawn("sleep", ["600"], { stdio: "ignore" });
             if (!child.pid) process.exit(1);
             require("node:fs").writeSync(1, String(child.pid) + "\\n");
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600_000);`,
          ]),
        );
        const zombie = Number(
          Option.getOrThrow(
            yield* parent.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
          ),
        );
        assert.isTrue(Number.isSafeInteger(zombie) && zombie > 1);
        process.kill(zombie, "SIGKILL");
        // A Mac under load shows it as exiting first.
        const dead = `until ps -o stat= -p ${zombie} | grep Z; do sleep 0.01; done`;
        assert.include((yield* runScript(home, ["-c", dead])).stdout, "Z");
        yield* fs.writeFileString(`${stateDir}/pid`, `${zombie}\n`);
        yield* fs.writeFileString(
          `${home}/.sshcode/userdata/server-runtime.json`,
          JSON.stringify({
            version: 1,
            pid: zombie,
            port: launched.remotePort,
            origin: `http://127.0.0.1:${launched.remotePort}`,
          }),
        );

        assert.equal((yield* runLaunch).serverKind, "managed");
        const replacementPid = yield* readManagedPid;
        assert.notEqual(replacementPid, zombie);
        assert.isTrue(isAlive(replacementPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  for (const action of ["launch", "launch after an update", "disconnect"] as const) {
    it.effect.skipIf(windowsHost)(
      `leaves a program alone that got its server's PID after a restart: ${action}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const { home, stateDir, launch, readManagedPid, runLaunch, launchManaged } =
            yield* prepareLaunch;
          const { launched, pid } = yield* launchManaged;
          process.kill(pid, "SIGKILL");
          while (yield* isListening(launched.remotePort)) yield* Effect.yieldNow;

          // Both files survive the restart and name a number another program has now.
          const other = yield* spawner.spawn(ChildProcess.make("sleep", ["600"]));
          yield* fs.writeFileString(`${stateDir}/pid`, `${other.pid}\n`);
          yield* fs.writeFileString(
            `${home}/.sshcode/userdata/server-runtime.json`,
            JSON.stringify({
              version: 1,
              pid: other.pid,
              port: launched.remotePort,
              origin: `http://127.0.0.1:${launched.remotePort}`,
            }),
          );

          if (action === "disconnect") {
            const stop = `${stateDir}/stop.sh`;
            yield* fs.writeFileString(stop, SshTunnel.buildRemoteStopScript("test-state"));
            const stopped = yield* runScript(home, [stop]);
            assert.equal(stopped.exitCode, 0, stopped.stderr);
            assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
          } else {
            if (action === "launch after an update") {
              yield* fs.writeFileString(`${stateDir}/run-t3.sh`, "# previous runner\n");
            }
            // Shorten the one-minute readiness budget so a failure stays fast.
            const script = yield* fs.readFileString(launch);
            yield* fs.writeFileString(
              launch,
              script.replaceAll('wait_ready "60000"', 'wait_ready "8000"'),
            );
            assert.equal((yield* runLaunch).serverKind, "managed");
            assert.notEqual(yield* readManagedPid, other.pid);
          }
          assert.isTrue(yield* other.isRunning);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000,
    );
  }

  it.effect.skipIf(windowsHost)(
    "adopts a server it has no managed record for instead of restarting it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, launchManaged, runLaunch } = yield* prepareLaunch;
        const { launched, pid } = yield* launchManaged;

        // An interrupted launch, or a recycled PID, can leave a PID that matches
        // the runtime file without the managed marker. A changed runner must not
        // turn that into a restart of a server this launcher cannot claim.
        yield* fs.remove(`${stateDir}/managed`);
        yield* fs.writeFileString(`${stateDir}/run-t3.sh`, "# superseded runner\n");
        assert.deepEqual(yield* runLaunch, {
          remotePort: launched.remotePort,
          serverKind: "external",
        });
        assert.isTrue(isAlive(pid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "keeps an adopted default-home server without launching another beside it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, runLaunch, startDefaultHomeServer } = yield* prepareLaunch;
        // Ownership files from an earlier managed launch that lost its PID.
        yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
        const servicePort = yield* startDefaultHomeServer(["--answer-once"]);

        // The server answers adoption and then stalls. A second readiness
        // probe would launch another server on the same home.
        assert.deepEqual(yield* runLaunch, { remotePort: servicePort, serverKind: "external" });
        assert.isFalse(yield* fs.exists(`${stateDir}/pid`));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "launches a replacement when the adopted server exits during the handover",
    () =>
      Effect.gen(function* () {
        const { readManagedPid, runLaunch, launchManaged, startDefaultHomeServer } =
          yield* prepareLaunch;
        const { pid: previousPid } = yield* launchManaged;
        yield* startDefaultHomeServer(["--exit-after-answer"], { unreaped: true });

        // The service answers adoption and then exits while the managed
        // server is being stopped, staying a zombie, so the script must launch
        // a new server rather than return the dead one. The freed port may be
        // reused.
        const result = yield* runLaunch;
        assert.equal(result.serverKind, "managed");
        const replacementPid = yield* readManagedPid;
        assert.notEqual(replacementPid, previousPid);
        assert.isTrue(isAlive(replacementPid));
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.effect.skipIf(windowsHost)(
    "parses the full sh -s launch script before running and exits without waiting for more input",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { home, launch, stateDir } = yield* prepareLaunch;
        const script = yield* fs.readFileString(launch);

        const runViaStdin = (stdin: string) =>
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make("sh", ["-s", "--", "test-state"], {
                env: { PATH: process.env.PATH ?? "", HOME: home },
                extendEnv: false,
                stdin: Stream.make(new TextEncoder().encode(stdin)),
              }),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(child.stdout)),
                Stream.mkString(Stream.decodeText(child.stderr)),
                child.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return { stdout, stderr, exitCode };
          });

        // A truncated launch script fails parsing before creating runner files.
        const end = script.lastIndexOf("\nfi\n");
        assert.isAbove(end, 0);
        const truncated = yield* runViaStdin(script.slice(0, end));
        assert.notEqual(truncated.exitCode, 0);
        assert.isFalse(yield* fs.exists(`${stateDir}/run-t3.sh`));

        // A sentinel after the script proves sh -s exits immediately after printing JSON.
        const completed = yield* runViaStdin(`${script}\nexit 86\n`);
        assert.equal(completed.exitCode, 0, completed.stderr);
        assert.equal(launchResult(completed.stdout).serverKind, "managed");
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  );
});
