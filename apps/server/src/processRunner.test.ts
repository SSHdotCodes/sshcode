import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as NonBlockingSpawner from "./process/NonBlockingSpawner.ts";
import * as ProcessRunner from "./processRunner.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly shell?: boolean | string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extendEnv?: boolean;
  };
};

// Accesses private properties of ChildProcessCommand for testing purposes
function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeHandle(input: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly onUnref?: () => void;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.sync(() => {
      input.onUnref?.();
      return Effect.void;
    }),
    stdin: input.stdin ?? Sink.drain,
    stdout:
      typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : (input.stdout ?? Stream.empty),
    stderr:
      typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : (input.stderr ?? Stream.empty),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeSpawner(
  f: (
    command: ChildProcessCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
) {
  return ChildProcessSpawner.make((command) => f(asChildProcessCommand(command)));
}

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (input: ProcessRunner.ProcessRunInput) =>
    Effect.service(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((runner) =>
        runner.run({
          ...input,
        }),
      ),
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

it.effect("can isolate the child environment from host credentials and command flags", () => {
  const spawner = makeSpawner((command) =>
    Effect.sync(() => {
      expect(command.options.extendEnv).toBe(false);
      expect(command.options.env).toEqual({ PATH: "/isolated/bin", HOME: "/isolated/home" });
      return makeHandle({ stdout: "ok" });
    }),
  );
  return runWith(spawner)({
    command: "/isolated/bin/cloudflared",
    args: ["--help"],
    env: { PATH: "/isolated/bin", HOME: "/isolated/home" },
    extendEnv: false,
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      TUNNEL_TOKEN: "host-secret",
      TUNNEL_FORCE_PROVISIONING_DNS: "true",
    }),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
});

describe("runProcess", () => {
  it.effect("preserves children only after a successful opt-in command has exited", () =>
    Effect.gen(function* () {
      for (const [code, preserve, expected] of [
        [0, undefined, false],
        [0, true, true],
        [255, true, false],
      ] as const) {
        const events: string[] = [];
        const spawner = makeSpawner(() =>
          Effect.succeed(
            makeHandle({
              exitCode: Effect.sync(() => {
                events.push("exited");
                return ChildProcessSpawner.ExitCode(code);
              }),
              onUnref: () => events.push("released"),
            }),
          ),
        );
        const result = yield* runWith(spawner)({
          command: "ssh",
          args: ["example"],
          preserveChildrenOnSuccess: preserve,
        });
        expect(result.code).toBe(code);
        expect(events).toEqual(expected ? ["exited", "released"] : ["exited"]);
      }
    }),
  );

  it.effect("collects stdout through an injected ChildProcessSpawner", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner((command) =>
        Effect.sync(() => {
          expect(command.command).toBe("fake");
          expect(command.args).toEqual(["stdout-bytes", "32"]);
          return makeHandle({ stdout: "x".repeat(32) });
        }),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "32"],
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("x".repeat(32));
      expect(result.timedOut).toBe(false);
    }),
  );

  it.effect("runs through the ProcessRunner service", () => {
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe("fake");
        expect(command.args).toEqual(["--service"]);
        return makeHandle({ stdout: "service ok" });
      }),
    );
    const layer = ProcessRunner.layer.pipe(
      Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    );

    return Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const result = yield* runner.run({
        command: "fake",
        args: ["--service"],
      });

      expect(result.stdout).toBe("service ok");
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves and escapes Windows command shims before spawning", () => {
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(
          [
            '^"C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd^"',
            '^"repos^"',
            '^"pr^"',
            '^"list^"',
            '^"--source-branch^"',
            '^"feature^ ^&^ release^"',
          ].join(" "),
        );
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe(true);
        return makeHandle({ stdout: "[]" });
      }),
    );

    return runWith(spawner)({
      command: "az",
      args: ["repos", "pr", "list", "--source-branch", "feature & release"],
      env: { AZURE_CONFIG_DIR: "C:\\Users\\tester\\.azure" },
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      }),
      Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
        env.PATH === "C:\\Users\\tester\\AppData\\Roaming\\npm" &&
        env.AZURE_CONFIG_DIR === "C:\\Users\\tester\\.azure"
          ? "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd"
          : undefined,
      ),
      Effect.map((result) => {
        expect(result.stdout).toBe("[]");
      }),
    );
  });

  it.effect("preserves resolved spawn context and cause", () =>
    Effect.gen(function* () {
      const cause = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "ChildProcessSpawner",
        method: "spawn",
        pathOrDescriptor: "/actual/fake",
      });
      const spawner = makeSpawner(() => Effect.fail(cause));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["--flag", "secret-token-value"],
        cwd: "/logical",
        spawnCwd: "/actual",
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessSpawnError");
      if (error._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError");
      }
      expect(error).toMatchObject({
        command: "fake",
        argumentCount: 2,
        cwd: "/logical",
        spawnCwd: "/actual",
        resolvedCommand: "fake",
        resolvedArgumentCount: 2,
        shell: false,
      });
      expect(error.cause).toBe(cause);
      expect(error.message).toBe("Failed to spawn process 'fake' in '/actual'");
      expect(error).not.toHaveProperty("args");
      expect(error).not.toHaveProperty("resolvedArgs");
      expect(error.message).not.toContain("secret-token-value");
    }),
  );

  it.effect("fails when output exceeds max buffer in default mode", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessOutputLimitError");
      if (error._tag !== "ProcessOutputLimitError") {
        return expect.fail("Expected ProcessOutputLimitError");
      }
      expect(error).toMatchObject({
        stream: "stdout",
        maxBytes: 128,
        observedBytes: 2048,
      });
      expect(error.message).toBe(
        "Process 'fake' stdout produced 2048 bytes, exceeding the 128 byte limit",
      );
    }),
  );

  it.effect("accepts output at the byte limit followed by an empty chunk", () =>
    Effect.gen(function* () {
      const output = new TextEncoder().encode("exactly");
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.make(output, new Uint8Array()),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["exact-limit"],
        maxOutputBytes: output.byteLength,
      });

      expect(result.stdout).toBe("exactly");
    }),
  );

  it.effect("fails fast on output limit before timeout for long-running output", () =>
    Effect.gen(function* () {
      const textChunk = "x".repeat(64);
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.fromIterable(Array.from({ length: 10 }, () => textChunk)).pipe(
              Stream.encodeText,
            ),
            exitCode: Effect.never,
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["spam-stdout"],
        maxOutputBytes: 128,
        timeout: "2 seconds",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ProcessRunner.ProcessOutputLimitError);
    }),
  );

  it.effect("truncates output when outputMode is truncate", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(128);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(false);
    }),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) => {
              const text = decoder.decode(chunk, { stream: true });
              return text.includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void;
            }),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-echo"],
        stdin: "stdin payload",
      });

      expect(result.stdout).toBe("stdin payload");
      expect(result.code).toBe(0);
    }),
  );

  // Node drops the input of a program that ends at that moment and reports neither end nor error.
  it.effect("does not wait for input that a program which has ended never took", () =>
    Effect.gen(function* () {
      const never = Sink.forEach(() => Effect.never);
      const spawner = makeSpawner(() =>
        Effect.succeed(makeHandle({ stderr: "refused", code: 128, stdin: never })),
      );
      const result = yield* runWith(spawner)({ command: "git", args: [], stdin: "commit\n" });
      expect(result.code).toBe(128);
      expect(result.stderr).toBe("refused");
    }),
  );

  it.effect.each(["write", "finish"] as const)(
    "handles a successful exit while stdin is waiting for %s",
    (phase) =>
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>();
        const stall = Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never));
        const stdin =
          phase === "write"
            ? Sink.forEach(() => stall)
            : Sink.drain.pipe(Sink.mapEffect(() => stall));
        const spawner = makeSpawner(() =>
          Effect.succeed(
            makeHandle({
              stdin,
              exitCode: Deferred.await(waiting).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        );
        const run = runWith(spawner)({ command: "fake", args: [], stdin: "payload" });
        if (phase === "write") {
          expect(yield* Effect.flip(run)).toMatchObject({
            _tag: "ProcessStdinError",
            stdinBytes: 7,
          });
        } else {
          expect((yield* run).code).toBe(0);
        }
      }),
  );

  // More input than a pipe holds, so writing it fails once the program is gone.
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "says why a program ended that did not read all its input",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const run = (script: string) =>
          runner.run({ command: "sh", args: ["-c", script], stdin: "x".repeat(1_000_000) });
        const refused = yield* run("echo refused >&2; exit 255");
        expect(refused.code).toBe(255);
        expect(refused.stderr).toBe("refused\n");
        // Success without having read everything is still worth an error.
        const error = yield* Effect.flip(run("exit 0"));
        expect(error._tag).toBe("ProcessStdinError");
      }).pipe(
        Effect.provide(
          ProcessRunner.layer.pipe(
            Layer.provide(NonBlockingSpawner.layer),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("returns output for non-zero exit codes", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stderr: "boom", code: 2 })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stderr-exit", "boom", "2"],
      });

      expect(result.code).toBe(2);
      expect(result.stderr).toBe("boom");
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "stops a SIGTERM-resistant helper on timeout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-timeout-" });
        const started = yield* Deferred.make<void>();
        const runner = yield* ProcessRunner.ProcessRunner;
        // Exit on our own if escalation regresses, so the fixture cannot outlive a failed test.
        const helper = `
          process.on("SIGTERM", () => {});
          setTimeout(() => require("node:fs").writeFileSync("escaped", "yes"), 5000);
          process.stdout.write("ready");
        `;
        const fiber = yield* runner
          .run({
            command: process.execPath,
            args: ["-e", helper],
            cwd,
            timeout: "1 second",
            onStdoutChunk: () => Deferred.doneUnsafe(started, Effect.void),
          })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(started);
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(fiber))._tag).toBe("ProcessTimeoutError");
        expect(yield* fs.exists(path.join(cwd, "escaped"))).toBe(false);
      }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect.each([1, 10])(
    "bounds a stuck spawner release after the process timeout and %s s grace",
    (grace) =>
      Effect.gen(function* () {
        // An uninterruptible OS wait can outlast SIGKILL. Release the fixture
        // even if the caller is still waiting so a regression cannot hang CI.
        const closing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.acquireRelease(Effect.succeed(makeHandle({ exitCode: Effect.never })), () =>
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        );
        const fiber = yield* runWith(spawner)({
          command: "fake",
          args: [],
          timeout: "1 second",
          ...(grace === 1 ? {} : { forceKillAfter: Duration.seconds(grace) }),
        }).pipe(Effect.flip, Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(closing);
        yield* TestClock.adjust(Duration.seconds(grace));
        const beforeGrace = fiber.pollUnsafe();
        yield* TestClock.adjust("2 seconds");
        const returned = fiber.pollUnsafe();
        yield* Deferred.succeed(finish, undefined);
        expect(beforeGrace).toBeUndefined();
        expect(returned, "the caller should have stopped waiting for release").toBeDefined();
        expect((yield* Fiber.join(fiber))._tag).toBe("ProcessTimeoutError");
      }),
  );

  it.effect("fails on timeout", () =>
    Effect.gen(function* () {
      let released = false;
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.never,
            onUnref: () => {
              released = true;
            },
          }),
        ),
      );
      const errorFiber = yield* runWith(spawner)({
        command: "fake",
        args: ["sleep"],
        cwd: "/logical",
        spawnCwd: "/actual",
        timeout: "50 millis",
        preserveChildrenOnSuccess: true,
      }).pipe(Effect.flip, Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(50));
      const error = yield* Fiber.join(errorFiber);

      expect(released).toBe(false);
      expect(error._tag).toBe("ProcessTimeoutError");
      if (error._tag !== "ProcessTimeoutError") {
        return expect.fail("Expected ProcessTimeoutError");
      }
      expect(error).toMatchObject({
        command: "fake",
        argumentCount: 1,
        cwd: "/logical",
        spawnCwd: "/actual",
        timeoutMs: 50,
      });
      expect(error.message).toBe("Process 'fake' in '/actual' timed out after 50ms");
    }),
  );

  it.effect("returns a synthetic timed out result when timeoutBehavior is timedOutResult", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.never,
          }),
        ),
      );
      const resultFiber = yield* runWith(spawner)({
        command: "fake",
        args: ["sleep"],
        timeout: "50 millis",
        timeoutBehavior: "timedOutResult",
      }).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(50));
      const result = yield* Fiber.join(resultFiber);

      expect(result).toMatchObject({
        stdout: "",
        stderr: "",
        code: null,
        timedOut: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    }),
  );
});

describe("isWindowsCommandNotFound", () => {
  it.effect("matches the localized German cmd.exe error text", () =>
    Effect.gen(function* () {
      const isCommandNotFound = yield* ProcessRunner.isWindowsCommandNotFound(
        1,
        "wird nicht als interner oder externer Befehl, betriebsfahiges Programm oder Batch-Datei erkannt",
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(isCommandNotFound).toBe(true);
    }),
  );
});

describe("commandName", () => {
  it("drops the directory from POSIX and Windows paths", () => {
    expect(ProcessRunner.commandName("/Users/me/.local/bin/claude")).toBe("claude");
    expect(ProcessRunner.commandName("C:\\Program Files\\nodejs\\npx.cmd")).toBe("npx.cmd");
    expect(ProcessRunner.commandName("git")).toBe("git");
  });
});
