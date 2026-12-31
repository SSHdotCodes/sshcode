import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";

const withTerminals = <A, E>(use: (terminals: AcpClientTerminals) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
    });
    return yield* use(terminals).pipe(Effect.ensuring(terminals.disposeAll));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("AcpClientTerminals", () => {
  it.live("gives commands that read stdin an immediate end of input", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const sessionId = "reader";
        const terminal = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: ["-e", "process.stdin.resume().on('end', () => console.log('done'))"],
        });
        const request = { sessionId, ...terminal };
        const exit = yield* terminals.waitForExit(request).pipe(Effect.timeout("3 seconds"));
        expect(exit.exitCode).toBe(0);
        expect((yield* terminals.output(request)).output.trim()).toBe("done");
      }),
    ),
  );

  it.effect("finishes after the child exits even when inherited output pipes remain open", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const pipeClosed = yield* Deferred.make<Uint8Array>();
      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Deferred.await(exited),
        isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
        kill: () => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
        stdin: Sink.drain,
        stdout: Stream.fromEffect(Deferred.await(pipeClosed)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      const terminal = yield* terminals.create({ sessionId: "session", command: "shell" });
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0));
      const waiting = yield* terminals
        .waitForExit({ sessionId: "session", ...terminal })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 0, signal: null });
      yield* terminals.release({ sessionId: "session", ...terminal });
      yield* terminals.disposeAll;
    }).pipe(Effect.scoped),
  );
  it.live("runs a command, buffers output, and reports the exit status", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "console.log('hello from acp'); process.exit(3);"],
        });

        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(3);

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.output).toContain("hello from acp");
        expect(output.truncated).toBe(false);
        expect(output.exitStatus?.exitCode).toBe(3);
      }),
    ),
  );

  it.effect("preserves UTF-8 when stderr interleaves a split stdout character", () =>
    Effect.gen(function* () {
      const stdoutStarted = yield* Deferred.make<void>();
      const stderrWritten = yield* Deferred.make<void>();
      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new Uint8Array([0xe2])).pipe(
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(stdoutStarted, undefined))),
          Stream.concat(Stream.fromEffectDrain(Deferred.await(stderrWritten))),
          Stream.concat(Stream.make(new Uint8Array([0x82, 0xac]))),
        ),
        stderr: Stream.fromEffectDrain(Deferred.await(stdoutStarted)).pipe(
          Stream.concat(Stream.make(new Uint8Array([0x58]))),
          Stream.concat(Stream.fromEffectDrain(Deferred.succeed(stderrWritten, undefined))),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({ sessionId: "session", command: "fixture" });
      const request = { sessionId: "session", ...terminal };
      yield* terminals.waitForExit(request);

      const output = yield* terminals.output(request);
      expect(output.output).toContain("€");
      expect(output.output).toContain("X");
      expect(output.output).not.toContain("\uFFFD");
      expect(output.truncated).toBe(false);
      expect(terminals.readOutputSnapshot("session", terminal.terminalId)?.output).toBe(
        output.output,
      );
    }).pipe(Effect.scoped),
  );

  it.live("resolves terminal environment from the requesting ACP session", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environmentForSession: (sessionId) => ({
          T3_TEST_ACP_SESSION_TOKEN: sessionId === "session-a" ? "token-a" : "token-b",
        }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);

      for (const [sessionId, expected] of [
        ["session-a", "token-a"],
        ["session-b", "token-b"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.env.T3_TEST_ACP_SESSION_TOKEN ?? '')"],
        });
        yield* terminals.waitForExit({ sessionId, terminalId: created.terminalId });
        const output = yield* terminals.output({ sessionId, terminalId: created.terminalId });
        expect(output.output).toBe(expected);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("does not inherit a launching thread's bridge settings in a Devin terminal", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environment: yield* HostProcess.Environment,
        environmentForSession: (sessionId) =>
          sessionId === "child"
            ? { T3CODE_THREAD_ID: "child", T3_ACP_MCP_NODE: "current" }
            : undefined,
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      for (const [sessionId, expected] of [
        ["child", "child|current||request"],
        ["unknown", "|||request"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: [
            "-e",
            "const env = process.env; process.stdout.write([env.T3CODE_THREAD_ID, env.T3_ACP_MCP_NODE, env.t3_Acp_Mcp_Endpoint, ...Object.keys(env).filter(k => k.toUpperCase() === 'T3_TEST_SHELL').map(k => env[k])].join('|'))",
          ],
          env: [{ name: "T3_TEST_SHELL", value: "request" }],
        });
        yield* terminals.waitForExit({ sessionId, ...created });
        expect((yield* terminals.output({ sessionId, ...created })).output).toBe(expected);
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_THREAD_ID: "launcher",
        T3_ACP_MCP_NODE: "launcher",
        t3_Acp_Mcp_Endpoint: "unrelated",
        t3_Test_Shell: "inherited",
      }),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    ),
  );

  it.live("runs Devin shell source with arguments, pipes, and session fallback variables", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environmentForSession: () => ({ T3_ACP_MCP_NODE: "mailbox-probe" }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      // Same command-only shape as the failed production commands and live capture.
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: 'printf "%s\\n" "$T3_ACP_MCP_NODE" | tr a-z A-Z',
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("MAILBOX-PROBE");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("runs Devin shell source as bash, not /bin/sh", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: "[[ -n x ]] && echo {1..3} && cat <(printf ok)",
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("1 2 3\nok");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live.each([
    { text: "a".repeat(64) + "TAIL", limit: 16 },
    { text: "€".repeat(16) + "TAIL", limit: 6 },
  ])("truncates buffered output from the beginning at the $limit byte limit", ({ text, limit }) =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", `process.stdout.write(${JSON.stringify(text)});`],
          outputByteLimit: limit,
        });
        yield* terminals.waitForExit({ sessionId: "session", terminalId: created.terminalId });

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.truncated).toBe(true);
        expect(output.output.endsWith("TAIL")).toBe(true);
        expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(limit);
        expect(output.output).not.toContain("\uFFFD");
        const snapshot = terminals.readOutputSnapshot("session", created.terminalId, 6);
        expect(snapshot?.output).toBe(limit === 6 ? "TAIL" : "aaTAIL");
        expect(snapshot?.truncated).toBe(true);
      }),
    ),
  );

  it.live("keeps bounded snapshots on a UTF-8 boundary without truncating terminal/output", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('a😀end')"],
        });
        yield* terminals.waitForExit({ sessionId: "session", ...created });
        expect(terminals.readOutputSnapshot("session", created.terminalId, 5)).toMatchObject({
          output: "end",
          truncated: true,
        });
        expect((yield* terminals.output({ sessionId: "session", ...created })).output).toBe(
          "a😀end",
        );
      }),
    ),
  );

  it.live("kills long-running commands and rejects released terminal handles", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
        });
        yield* terminals.kill({ sessionId: "session", terminalId: created.terminalId });
        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode === 0 ? null : exit.exitCode).not.toBe(0);
        // Windows has no signals: a killed process only reports an exit code.
        if (yield* HostProcess.isWindows) {
          expect(exit.signal).toBeNull();
        } else {
          expect(exit.signal).toBe("SIGTERM");
        }

        yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
        const rejected = yield* Effect.flip(
          terminals.output({ sessionId: "session", terminalId: created.terminalId }),
        );
        expect(rejected.message).toContain("unknown terminal ID");

        // Embedded tool-call content still renders released terminals.
        expect(terminals.readOutputSnapshot("session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.effect.each([
    { deadline: "default", forceKillAfter: undefined, deadlineMillis: 5000 },
    { deadline: "configured", forceKillAfter: "250 millis" as const, deadlineMillis: 250 },
  ])(
    "waits for the $deadline deadline before force-killing a SIGTERM-ignoring terminal",
    ({ forceKillAfter, deadlineMillis }) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exited),
          isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          // Model a process that only exits when the spawner escalates after its deadline.
          kill: (options) =>
            options?.forceKillAfter === undefined
              ? Deferred.await(exited).pipe(Effect.asVoid)
              : Effect.sleep(options.forceKillAfter).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137))),
                  Effect.asVoid,
                ),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: process.cwd(),
          ...(forceKillAfter === undefined ? {} : { forceKillAfter }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(child)),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137)).pipe(
            Effect.andThen(terminals.disposeAll),
          ),
        );
        const terminal = yield* terminals.create({
          sessionId: "session",
          command: "ignores-SIGTERM",
        });
        const request = { sessionId: "session", ...terminal };
        const killing = yield* terminals.kill(request).pipe(Effect.forkChild);
        const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

        yield* TestClock.adjust(deadlineMillis - 1);
        expect(yield* child.isRunning).toBe(true);
        expect(killing.pollUnsafe()).toBeUndefined();
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* child.isRunning).toBe(false);
        yield* Fiber.join(killing);
        expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 137, signal: null });
      }).pipe(Effect.scoped),
  );

  it.live("force-kills commands that ignore SIGTERM and resolves wait_for_exit", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const ready = yield* Deferred.make<void>();
      const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      let stdout = "";
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        forceKillAfter: "50 millis",
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
          ...spawner,
          spawn: (command) =>
            spawner.spawn(command).pipe(
              Effect.tap((child) => Deferred.succeed(spawned, child)),
              Effect.map((child) => ({
                ...child,
                stdout: child.stdout.pipe(
                  Stream.tap((chunk) => {
                    stdout += Buffer.from(chunk).toString("utf8");
                    return stdout.includes("ready")
                      ? Deferred.succeed(ready, undefined)
                      : Effect.void;
                  }),
                ),
              })),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "session",
        command: process.execPath,
        args: [
          "-e",
          "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
        ],
      });
      const child = yield* Deferred.await(spawned);
      // Reap only this test's captured child, including when the regression fails.
      yield* Effect.addFinalizer(() => child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore));
      yield* Deferred.await(ready);

      const request = { sessionId: "session", ...terminal };
      yield* terminals.kill(request);
      const exit = yield* terminals.waitForExit(request);
      // Windows has no signals: the command is terminated without a signal name.
      if (!(yield* HostProcess.isWindows)) {
        expect(exit).toEqual({ exitCode: null, signal: "SIGKILL" });
      }
      expect(yield* child.isRunning).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("reserves terminal capacity across concurrent creates", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const results = yield* Effect.all(
          Array.from({ length: 17 }, () =>
            terminals
              .create({
                sessionId: "session",
                command: process.execPath,
                args: ["-e", "setInterval(() => {}, 1000);"],
              })
              .pipe(Effect.result),
          ),
          { concurrency: "unbounded" },
        );

        expect(results.filter(Result.isSuccess)).toHaveLength(16);
        expect(results.filter(Result.isFailure)).toHaveLength(1);
      }),
    ),
  );

  it.live("bounds retained snapshots after terminals are released", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const terminalIds: string[] = [];
        for (let index = 0; index < 33; index += 1) {
          const created = yield* terminals.create({
            sessionId: "session",
            command: process.execPath,
            args: ["-e", `process.stdout.write('${index}');`],
          });
          yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
          terminalIds.push(created.terminalId);
        }

        expect(terminals.readOutputSnapshot("session", terminalIds[0]!)).toBeUndefined();
        expect(terminals.readOutputSnapshot("session", terminalIds.at(-1)!)).toBeDefined();
      }),
    ),
  );

  it.live(
    "bounds unreleased terminal handles without invalidating existing ids",
    () =>
      withTerminals((terminals) =>
        Effect.gen(function* () {
          const terminalIds: string[] = [];
          for (let index = 0; index < 64; index += 1) {
            const created = yield* terminals.create({
              sessionId: "session",
              command: process.execPath,
              args: ["-e", `process.stdout.write('${index}');`],
            });
            yield* terminals.waitForExit({
              sessionId: "session",
              terminalId: created.terminalId,
            });
            terminalIds.push(created.terminalId);
          }

          const rejected = yield* terminals
            .create({
              sessionId: "session",
              command: process.execPath,
              args: ["-e", ""],
            })
            .pipe(Effect.result);
          expect(Result.isFailure(rejected)).toBe(true);
          expect(terminals.readOutputSnapshot("session", terminalIds[0]!)).toBeDefined();
          expect(terminals.readOutputSnapshot("session", terminalIds.at(-1)!)).toBeDefined();
        }),
      ),
    // Spawns 64 processes: under a busy machine that takes longer than the 5 s default.
    30_000,
  );

  it.live("trims released snapshots before output the agent can still request", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const sessionId = "session";
        const limit = 8 * 1024 * 1024;
        const run = Effect.fnUntraced(function* (bytes: number) {
          const terminal = yield* terminals.create({
            sessionId,
            command: process.execPath,
            args: ["-e", `process.stdout.write(Buffer.alloc(${bytes}, 97))`],
            outputByteLimit: limit,
          });
          const request = { sessionId, ...terminal };
          yield* terminals.waitForExit(request);
          return request;
        });
        const pending = yield* run(4);
        const released = yield* run(limit);
        yield* terminals.release(released);
        yield* run(limit);

        const result = yield* terminals.output(pending);
        expect(result.output).toBe("aaaa");
        expect(result.truncated).toBe(false);
        const snapshot = terminals.readOutputSnapshot(sessionId, released.terminalId);
        expect(snapshot?.truncated).toBe(true);
        expect(snapshot?.output.length).toBe(limit - 4);
      }),
    ),
  );

  it.live("bounds aggregate output retained across unreleased terminals", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const terminalIds: string[] = [];
        for (let index = 0; index < 3; index += 1) {
          const created = yield* terminals.create({
            sessionId: "session",
            command: process.execPath,
            args: ["-e", "process.stdout.write('x'.repeat(8 * 1024 * 1024));"],
            outputByteLimit: 8 * 1024 * 1024,
          });
          yield* terminals.waitForExit({
            sessionId: "session",
            terminalId: created.terminalId,
          });
          terminalIds.push(created.terminalId);
        }

        const snapshots = terminalIds.map((terminalId) =>
          terminals.readOutputSnapshot("session", terminalId)!,
        );
        const retainedBytes = snapshots.reduce(
          (total, snapshot) => total + Buffer.byteLength(snapshot.output),
          0,
        );
        expect(retainedBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
        expect(snapshots.some((snapshot) => snapshot.truncated)).toBe(true);
      }),
    ),
  );

  it.live("rejects terminal handles from a different ACP session", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "owner-session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned');"],
        });
        const foreignRequest = {
          sessionId: "foreign-session",
          terminalId: created.terminalId,
        };
        const results = yield* Effect.all(
          [
            terminals.output(foreignRequest),
            terminals.waitForExit(foreignRequest),
            terminals.kill(foreignRequest),
            terminals.release(foreignRequest),
          ].map((effect) => effect.pipe(Effect.result)),
          { concurrency: "unbounded" },
        );

        expect(results.every(Result.isFailure)).toBe(true);
        expect(terminals.readOutputSnapshot("foreign-session", created.terminalId)).toBeUndefined();
        expect(terminals.readOutputSnapshot("owner-session", created.terminalId)).toBeDefined();
      }),
    ),
  );
});

describe("resolveEmbeddedTerminalContent", () => {
  it("rewrites terminal content into text from the buffered snapshot", () => {
    const notification = {
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "call-1",
        content: [
          { type: "content" as const, content: { type: "text" as const, text: "before" } },
          { type: "terminal" as const, terminalId: "t3-term-1" },
          { type: "terminal" as const, terminalId: "t3-term-unknown" },
        ],
      },
    };

    const resolved = resolveEmbeddedTerminalContent(notification, (sessionId, terminalId) =>
      sessionId === "session" && terminalId === "t3-term-1"
        ? { output: "compiled 3 files", truncated: false, exitStatus: undefined }
        : undefined,
    );

    expect(resolved.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: { type: "text", text: "compiled 3 files" } },
        { type: "content", content: { type: "text", text: "[terminal t3-term-unknown]" } },
      ],
    });
  });
});
