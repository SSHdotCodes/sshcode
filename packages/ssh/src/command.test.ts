import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  baseSshArgs,
  getLastNonEmptyOutputLine,
  parseSshResolveOutput,
  redactSshErrorOutput,
  remoteStateKey,
  sshPromptHosts,
  runSshCommand,
} from "./command.ts";
import { SshCommandError } from "./errors.ts";

const encoder = new TextEncoder();

const makeFailedProcess = (input: {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 1)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeNeverFinishingProcess = () => {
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
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it("expects a password question under every name ssh may use for the target", () => {
    const target = parseSshResolveOutput(
      "devbox",
      "hostname 10.0.0.5\nuser me\nport 22\nhostkeyalias devbox.internal\n",
    );
    assert.deepEqual(sshPromptHosts(target), ["devbox", "10.0.0.5", "devbox.internal"]);
    assert.deepEqual(sshPromptHosts({ ...target, hostKeyAlias: "" }).slice(0, 2), [
      "devbox",
      "10.0.0.5",
    ]);
  });

  it.effect("builds interactive ssh args without forcing batch mode", () =>
    Effect.sync(() => {
      assert.deepEqual(
        baseSshArgs(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { batchMode: "no" },
        ),
        // The helper has one answer: a wrong password must count as one failed sign-in, not three.
        [
          "-o",
          "BatchMode=no",
          "-o",
          "NumberOfPasswordPrompts=1",
          "-o",
          "ConnectTimeout=10",
          "-p",
          "2222",
        ],
      );
    }),
  );

  it.effect("passes an option-shaped alias to ssh as the destination", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args);
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "bad hostname\n" }));
    });
    return runSshCommand(
      { alias: "-oProxyCommand=false", hostname: "devbox", username: null, port: null },
      { remoteCommandArgs: ["sh", "-s"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.deepEqual(spawned[0]?.slice(-4), ["--", "-oProxyCommand=false", "sh", "-s"]);
        assert.include(spawned[0] ?? [], "ServerAliveInterval=5");
        assert.include(spawned[0] ?? [], "ServerAliveCountMax=3");
      }),
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("omits keepalive options for local ssh -G config resolution", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args);
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "" }));
    });
    return runSshCommand(
      { alias: "devbox", hostname: "devbox", username: null, port: null },
      { preHostArgs: ["-G"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.notInclude(spawned[0] ?? [], "ServerAliveInterval=5");
        assert.notInclude(spawned[0] ?? [], "ServerAliveCountMax=3");
      }),
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
        "711bc738002d72fd",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the last non-empty ssh output line", () =>
    Effect.sync(() => {
      assert.equal(
        getLastNonEmptyOutputLine(
          ["Welcome to the host", "", '{"credential":"pairing-token"}', ""].join("\n"),
        ),
        '{"credential":"pairing-token"}',
      );
    }),
  );

  it.effect("includes stdout in non-zero command failures when stderr is empty", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: "Pairing token creation failed\n" })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, "Pairing token creation failed");
        assert.equal(result.failure.stdout, "Pairing token creation failed\n");
        assert.equal(result.failure.stderr, "");
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it("hides the pairing code a server printed before it failed", () => {
    const printed = [
      "Connection string: http://127.0.0.1:3773",
      "Token: PAIRCODE1234",
      "Pairing URL: http://127.0.0.1:3773/pair#token=PAIRCODE1234&key=abc",
      "",
      "  \u2588\u2580\u2584\u2588 \u2588  ",
      "Error: listen EADDRINUSE",
    ].join("\n");
    assert.equal(
      redactSshErrorOutput(printed),
      [
        "Connection string: http://127.0.0.1:3773",
        "Token: [redacted]",
        "Pairing URL: http://127.0.0.1:3773/pair#token=[redacted]&key=[REDACTED]",
        "",
        "Error: listen EADDRINUSE",
      ].join("\n"),
    );
  });

  it.effect("shows no password that the far computer's log quotes", () => {
    const secret = "madeUp0123456789abcdefABCDEF";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeFailedProcess({
          stdout: "",
          stderr: `The server did not start.\ncould not connect to postgres://me:${secret}@db/app\n`,
        }),
      ),
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        runSshCommand(
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );
      assert.instanceOf(error, SshCommandError);
      assert.notInclude(`${error.message}${error.stderr}`, secret);
      assert.equal(
        error.message,
        "The server did not start.\ncould not connect to postgres://me:[REDACTED]@db/app",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect(
    "says what to do about a computer whose key ssh does not know, or knows otherwise",
    () => {
      const messageFor = (stderr: string, exitCode: number) =>
        Effect.flip(
          runSshCommand(
            { alias: "devbox", hostname: "devbox", username: "me", port: null },
            { remoteCommandArgs: ["sh", "-s"] },
          ),
        ).pipe(
          Effect.map((error) => error.message),
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.succeed(makeFailedProcess({ stdout: "", stderr, exitCode })),
                ),
              ),
            ),
          ),
        );
      return Effect.gen(function* () {
        const failed = "Host key verification failed.\n";
        assert.equal(
          yield* messageFor(failed, 255),
          "This computer doesn't know me@devbox yet. Connect to it once with ssh in a terminal and confirm its key, then try again.",
        );
        assert.equal(
          yield* messageFor(
            `@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nOffending key in known_hosts:3\n${failed}`,
            255,
          ),
          "me@devbox answered with another key than before. If it was not set up anew, something else may be answering in its place. Check it with ssh in a terminal, then try again.",
        );
        // What the far computer says about a third one stays as it is.
        assert.equal(yield* messageFor(failed, 1), failed.trim());
      });
    },
  );

  it.effect("redacts hubToken from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"hubToken":"hub-session-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.notInclude(result.failure.message, "hub-session-secret");
        assert.notInclude(result.failure.stdout ?? "", "hub-session-secret");
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("fails commands that never finish", () => {
    const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeNeverFinishingProcess()));
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          runSshCommand(
            {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "julius",
              port: 2222,
            },
            { timeoutMs: 1 },
          ),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "That computer did not answer over SSH in time.");
      }
    }).pipe(Effect.provide(layerProcess));
  });
});
