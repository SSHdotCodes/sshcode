import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { beforeEach, vi } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as MonitorService from "./MonitorService.ts";
import * as ServerConfig from "../config.ts";

const threadId = ThreadId.make("thread:monitor-test");
const input = {
  threadId,
  cwd: process.cwd(),
  requestNamespace: "test",
  command: "watch",
  description: "Build",
};

beforeEach(() => {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  return () => kill.mockRestore();
});

const makeProcess = Effect.gen(function* () {
  const stdout = yield* Queue.unbounded<readonly [string, Deferred.Deferred<void>], Cause.Done>();
  const stderr = yield* Queue.unbounded<readonly [string, Deferred.Deferred<void>], Cause.Done>();
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  let released = false;
  const read = (queue: typeof stdout) =>
    Stream.fromQueue(queue).pipe(
      Stream.flatMap(([text, read]) =>
        Stream.concat(
          Stream.encodeText(Stream.make(text)),
          Stream.fromEffect(Deferred.succeed(read, undefined)).pipe(Stream.drain),
        ),
      ),
    );
  const write = (queue: typeof stdout, text: string) =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      yield* Queue.offer(queue, [text, read]);
      yield* Deferred.await(read);
    });
  const release = Effect.gen(function* () {
    released = true;
    yield* Queue.end(stdout);
    yield* Queue.end(stderr);
  });
  return {
    handle: ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(4194300),
      exitCode: Deferred.await(exit),
      isRunning: Effect.sync(() => !released),
      kill: () => release,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: read(stdout),
      stderr: read(stderr),
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    }),
    release,
    released: () => released,
    stdout: (text: string) => write(stdout, text),
    stderr: (text: string) => write(stderr, text),
    finish: (code: number) =>
      Effect.gen(function* () {
        yield* Queue.end(stdout);
        yield* Queue.end(stderr);
        yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(code));
      }),
  };
});

const withMonitor = <A, E, R>(
  test: (
    service: MonitorService.MonitorService["Service"],
    child: Effect.Success<typeof makeProcess>,
  ) => Effect.Effect<A, E, R>,
  beforeSpawn: Effect.Effect<void> = Effect.void,
  /** Runs before each file write, such as a disk that takes its time. */
  beforeWrite: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const child = yield* makeProcess;
    const fs = yield* FileSystem.FileSystem;
    const spawner = ChildProcessSpawner.make(() =>
      beforeSpawn.pipe(
        Effect.andThen(Effect.acquireRelease(Effect.succeed(child.handle), () => child.release)),
      ),
    );
    return yield* Effect.flatMap(MonitorService.MonitorService, (service) =>
      test(service, child),
    ).pipe(
      Effect.provide(
        MonitorService.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          Layer.provide(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (...args) =>
                Effect.andThen(beforeWrite, fs.writeFileString(...args)),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("MonitorService", () => {
  it.effect("an ordinary Linux monitor warns when memory ran out in a shared group", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, wakeOn: false });
        yield* child.finish(0);
        const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        expect(event?.notification.summary).toContain("possibly in another job");
        expect(event?.text).toContain("memory ran out");
        expect(event?.text).toContain("exited with code 0");
      }),
    ).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ command, args, name }) =>
          Effect.succeed({ command, args, jobMemory: { unit: name } }),
        jobOom: ({ unit }) => Effect.succeed(unit === "monitor" ? "shared" : undefined),
      }),
    ),
  );

  it.effect("a monitor stopped while its memory is checked says only that it was stopped", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const event = yield* withMonitor((service, child) =>
        Effect.gen(function* () {
          const { monitorId } = yield* service.start({ ...input, wakeOn: false });
          yield* child.finish(0);
          yield* Deferred.await(checkStarted);
          const stopping = yield* Effect.forkChild(service.stop(threadId, monitorId));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(stopping);
          const [ev] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          return ev!;
        }),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, jobMemory: { unit: "t3code-monitor-1.scope" } }),
          jobOom: () =>
            Deferred.succeed(checkStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.as("job" as const),
            ),
        }),
      );
      expect(event.notification.outcome).toBe("cancelled");
      expect(event.notification.summary).toBe("Build: stopped");
    }),
  );

  it.live("a monitor its chat may no longer run does not blame memory after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "denied-monitor-" });
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), dir)),
      );
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(config.stateDir, "monitors.json"),
        JSON.stringify({
          version: 1,
          monitors: [
            {
              monitorId: "monitor:11111111-1111-4111-8111-111111111111",
              threadId,
              command: "echo hi",
              description: "Watch CI",
              cwd: process.cwd(),
              startedAt: 1000,
              timeoutMs: null,
              persistent: true,
              restartable: true,
              silenceMs: null,
              sequence: 0,
              delivered: [],
              watcherMemory: { unit: "t3code-monitor-abc.scope", sharedAtStart: 0 },
            },
          ],
        }),
      );
      const spawner = ChildProcessSpawner.make(() => Effect.die("should not spawn"));
      const event = yield* Effect.gen(function* () {
        const service = yield* MonitorService.MonitorService;
        yield* service.recover(() => Effect.succeed("denied"));
        const [ev] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        return ev!;
      }).pipe(
        Effect.provide(
          MonitorService.layer.pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          jobOom: () => Effect.succeed("shared" as const),
        }),
      );
      expect(event.notification.summary).toBe(
        "Watch CI: stopped because this chat no longer has full access",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    [false, 0],
    [false, 7],
    ["^ready", 0],
    ["^ready", 7],
  ] as const)(
    "keeps non-waking output readable and always reports exit (wakeOn=%s, code=%s)",
    ([wakeOn, code]) =>
      withMonitor((service, child) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn });
          const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
          yield* service.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkChild,
          );
          yield* child.stdout("progress\n");
          yield* child.stderr("diagnostic\n");
          yield* TestClock.adjust("3 minutes");
          expect(yield* Queue.size(events)).toBe(0);
          expect((yield* service.list(threadId))[0]?.output).toBe("progress\ndiagnostic\n");

          if (typeof wakeOn === "string") {
            // Matching is independent of the bounded panel text and includes both pipes.
            yield* child.stdout("noise\n".repeat(100) + "rea");
            yield* child.stdout("dy stdout\r\n");
            yield* TestClock.adjust("1 second");
            expect((yield* Queue.take(events)).notification).toMatchObject({
              outcome: "updated",
              detail: "ready stdout",
            });
            yield* child.stderr("ready stderr\n");
            yield* TestClock.adjust("1 second");
            expect((yield* Queue.take(events)).notification).toMatchObject({
              outcome: "updated",
              detail: "ready stderr",
            });
            expect(yield* Queue.size(events)).toBe(0);
          }
          yield* child.stdout("final partial");
          yield* child.finish(code);
          const end = yield* Queue.take(events);
          expect(end.notification).toMatchObject({
            outcome: code === 0 ? "completed" : "failed",
            summary: `Build: exited with code ${code}`,
          });
          expect(end.notification.detail).toContain("final partial");
          yield* TestClock.adjust("3 minutes");
          expect(yield* Queue.size(events)).toBe(0);
        }),
      ),
  );

  it.effect("streams bounded output without waking an exit-only monitor", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, wakeOn: false });
        const snapshots =
          yield* Queue.unbounded<ReadonlyArray<import("@t3tools/contracts").MonitorInfo>>();
        yield* service.stream(threadId).pipe(
          Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
          Effect.forkChild,
        );
        yield* Queue.take(snapshots);
        yield* child.stdout("x".repeat(16_000) + "\n");
        yield* TestClock.adjust("1 second");
        const snapshot = yield* Queue.take(snapshots);
        expect(snapshot[0]?.output).toHaveLength(8_000);
        expect(snapshot[0]?.output).toMatch(/x\n$/);
        yield* service.stopThread(threadId);
      }),
    ),
  );

  it.effect.each([false, "ready"] as const)("timeouts always wake with wakeOn=%s", (wakeOn) =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, wakeOn, timeoutMs: 2_000 });
        // Wait for matcher startup and the readers before advancing the test clock.
        yield* child.stdout("noise\n");
        yield* TestClock.adjust("2 seconds");
        const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        expect(event?.notification).toMatchObject({
          outcome: "failed",
          summary: "Build: timed out",
        });
      }),
    ),
  );

  it.effect.each([
    [60_000, "1 min"],
    [90_000, "90 s"],
    [2_700_000, "45 min"],
    [5_400_000, "1.5 h"],
  ] as const)(
    "explicit silence alerts still wake an exit-only monitor, after %s ms",
    ([silenceMs, told]) =>
      withMonitor((service, child) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn: false, persistent: true, silenceMs });
          yield* child.stdout("progress\n");
          yield* TestClock.adjust(silenceMs);
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event?.notification.summary).toBe(`Build: no output for ${told}`);
          yield* service.stopThread(threadId);
        }),
      ),
  );

  it.effect.each([
    [false, 2],
    [undefined, 1],
  ] as const)(
    "an ordinary monitor repeating an error wakes at once (wakeOn=%s, wakes=%s)",
    ([wakeOn, wakes]) =>
      withMonitor((service, child) =>
        Effect.gen(function* () {
          const collected = yield* service.events.pipe(
            Stream.takeUntil((event) => event.notification.outcome !== "updated"),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* service.start({
            ...input,
            persistent: true,
            ...(wakeOn === undefined ? {} : { wakeOn }),
          });
          const crash = (attempt: number) =>
            child.stderr(
              `Traceback (most recent call last):\n  File "/srv/app.py", line 3, in <module>\nConnectionRefusedError: [Errno 61] attempt ${attempt} refused\n`,
            );
          // Every four minutes for an hour; the second wake needs one that waits for it.
          for (let attempt = 0; attempt < 15; attempt++) {
            yield* crash(attempt);
            yield* TestClock.adjust("4 minutes");
          }
          yield* child.finish(1);
          const events = yield* Fiber.join(collected);
          const stuck = events.filter((event) => event.urgent === true);
          expect(stuck.map((event) => event.notification.summary)).toEqual(
            [
              "Build: still running, same error 4× in 12 min: ConnectionRefusedError: [Errno 61] attempt 3 refused",
              "Build: still running, same error 12× in 44 min: ConnectionRefusedError: [Errno 61] attempt 11 refused",
            ].slice(0, wakes),
          );
          expect(events.at(-1)?.notification.summary).toBe("Build: exited with code 1");
        }),
      ),
  );

  it.effect("an ordinary monitor past its expected time wakes once, never after it ends", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        const collected = yield* service.events.pipe(
          Stream.takeUntil((event) => event.notification.outcome !== "updated"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* service.start({ ...input, wakeOn: false, persistent: true, expectMinutes: 30 });
        yield* child.stdout("step 1 of 40\n");
        yield* TestClock.adjust("44 minutes");
        expect(collected.pollUnsafe()).toBeUndefined();
        yield* child.stdout("step 2 of 40\n");
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("2 hours");
        yield* child.finish(0);
        expect((yield* Fiber.join(collected)).map((event) => event.notification.summary)).toEqual([
          "Build: still running after 45 min (expected 30 min); last output: step 2 of 40",
          "Build: exited with code 0",
        ]);
      }),
    ),
  );

  it.effect("an ordinary monitor that ends before its expected time does not wake later", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
        yield* service.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkChild,
        );
        yield* service.start({ ...input, wakeOn: false, expectMinutes: 5 });
        yield* child.finish(0);
        expect((yield* Queue.take(events)).notification.summary).toBe("Build: exited with code 0");
        yield* TestClock.adjust("1 hour");
        expect(yield* Queue.size(events)).toBe(0);
      }),
    ),
  );

  it.effect("rejects invalid ordinary regexes and changes to a retried wake policy", () =>
    withMonitor((service) =>
      Effect.gen(function* () {
        expect((yield* service.start({ ...input, wakeOn: "[" }).pipe(Effect.flip)).reason).toBe(
          "invalid-options",
        );
        expect(yield* service.list(threadId)).toEqual([]);
        const request = { ...input, clientRequestId: "policy" };
        yield* service.start(request);
        expect((yield* service.start({ ...request, wakeOn: false }).pipe(Effect.flip)).reason).toBe(
          "invalid-request",
        );
        yield* service.stopThread(threadId);
      }),
    ),
  );

  it.effect("holds open work from admission through the last notification delivery", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        expect(service.hasOpenWork(threadId)).toBe(true);
        yield* child.finish(0);
        // stop waits for process cleanup, including removal from the live roster.
        const stopping = service.stopThread(threadId);
        const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        expect(service.hasOpenWork(threadId)).toBe(true);
        yield* service.acknowledge(event);
        yield* stopping;
        expect(service.hasOpenWork(threadId)).toBe(false);
      }),
    ),
  );

  it.effect("thread stop catches a monitor whose process is still spawning", () =>
    Effect.gen(function* () {
      const spawning = yield* Deferred.make<void>();
      const allowSpawn = yield* Deferred.make<void>();
      yield* withMonitor(
        (service, child) =>
          Effect.gen(function* () {
            const starting = yield* service.start(input).pipe(Effect.forkChild);
            yield* Deferred.await(spawning);
            const stopping = yield* service.stopThread(threadId).pipe(Effect.forkChild);
            // Let stop reach admission before releasing the process spawn.
            yield* Effect.yieldNow;
            yield* Deferred.succeed(allowSpawn, undefined);
            yield* Fiber.join(starting);
            yield* Fiber.join(stopping);
            expect(yield* service.list(threadId)).toEqual([]);
            expect(child.released()).toBe(true);
            const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            expect(service.canDeliver(event)).toBe(false);
          }),
        Deferred.succeed(spawning, undefined).pipe(Effect.andThen(Deferred.await(allowSpawn))),
      );
    }),
  );

  it.effect("streams only changes to the requested thread's roster", () =>
    withMonitor((service) =>
      Effect.gen(function* () {
        const subscribed = yield* Deferred.make<void>();
        const snapshots = yield* service.stream(threadId).pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        yield* service.start({ ...input, threadId: ThreadId.make("unrelated") });
        const { monitorId } = yield* service.start(input);
        expect(
          (yield* Fiber.join(snapshots)).map((entries) => entries.map((entry) => entry.monitorId)),
        ).toEqual([[], [monitorId]]);
        yield* service.stopThread(threadId);
      }),
    ),
  );

  it.effect("batches the first output after a long idle period", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, persistent: true });
        yield* TestClock.adjust("2 hours");
        const events = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* child.stdout("first\n");
        yield* TestClock.adjust("500 millis");
        yield* child.stdout("second\n");
        expect(events.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(events))[0]?.notification.detail).toBe("first\nsecond");
        yield* service.stopThread(threadId);
      }),
    ),
  );

  it.effect("batches nearby lines after a quiet window, preserving partial lines", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        const next = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* child.stdout("first\npar");
        yield* TestClock.adjust("500 millis");
        yield* child.stdout("tial\nthird\n");
        yield* TestClock.adjust("750 millis");
        expect(next.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("250 millis");
        const [event] = yield* Fiber.join(next);
        expect(event?.notification).toMatchObject({
          source: { kind: "monitor" },
          summary: "Build: output",
          detail: "first\npartial\nthird",
        });
        yield* service.stopThread(threadId);
        expect(child.released()).toBe(true);
      }),
    ),
  );

  it.effect("flushes on exit and reports code and a bounded stderr tail", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        const events = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* child.stdout("ready\nlast partial");
        yield* child.stderr("x".repeat(5_000) + " failure");
        yield* child.finish(7);
        // Output still batched at exit goes out with the exit status, as one wake.
        const [event] = yield* Fiber.join(events);
        expect(event?.notification).toMatchObject({
          outcome: "failed",
          summary: "Build: exited with code 7",
        });
        expect(event?.notification.detail).toMatch(/^ready\nlast partial\nStderr tail:\nx/);
        expect(event?.notification.detail).toHaveLength(19 + 4_013);
        expect(event?.notification.detail).toMatch(/ failure$/);
        expect(yield* service.list(threadId)).toEqual([]);
      }),
    ),
  );

  it.effect.each(["sleep", "overdue", "set back", "set ahead"] as const)(
    "keeps the original monitor timeout through a clock change (%s)",
    (change) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const asleep = change === "sleep" || change === "overdue";
        let shift = 0;
        const now = () => clock.currentTimeMillisUnsafe() + shift;
        yield* withMonitor((service, child) =>
          Effect.gen(function* () {
            yield* service.start({
              ...input,
              timeoutMs: 3_600_000,
              ...(change !== "set back" ? { expectMinutes: 20 } : {}),
              wakeOn: false,
            });
            yield* child.stdout("watching\n");
            // A sleeping computer's clock and uptime advance, its process timers stand still.
            // A corrected clock jumps alone.
            yield* TestClock.adjust("1 minute");
            shift =
              change === "overdue"
                ? 30 * 60_000
                : change === "set back"
                  ? -365 * 86_400_000
                  : 9 * 3_600_000;
            const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
            yield* service.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkChild,
            );
            if (change === "set ahead") {
              // The job really ran for two minutes, then for half an hour.
              yield* TestClock.adjust("1 minute");
              expect(child.released()).toBe(false);
              expect(yield* Queue.size(events)).toBe(0);
              yield* TestClock.adjust("28 minutes");
              const event = yield* Queue.take(events);
              expect(event.notification.summary).toContain("still running after 30 min");
            }
            yield* TestClock.adjust(
              change === "set back"
                ? "59 minutes"
                : change === "set ahead"
                  ? "30 minutes"
                  : "1 minute",
            );
            expect(child.released()).toBe(change !== "overdue");
            expect(yield* Queue.size(events)).toBe(1);
            const event = yield* Queue.take(events);
            if (change === "overdue") {
              expect(event.notification.summary).toContain("still running after 32 min");
              yield* service.stopThread(threadId);
            } else expect(event.notification.summary).toBe("Build: timed out");
          }),
        ).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillisUnsafe: now,
            currentTimeMillis: Effect.sync(now),
          }),
          Effect.provideService(
            MonitorService.HostUptime,
            Effect.sync(() => clock.currentTimeMillisUnsafe() + (asleep ? shift : 0)),
          ),
        );
      }),
  );

  it.effect("times out and releases the process before the final notice", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, timeoutMs: 2_000 });
        const events = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("2 seconds");
        const [event] = yield* Fiber.join(events);
        expect(event?.notification).toMatchObject({
          outcome: "failed",
          summary: "Build: timed out",
        });
        expect(child.released()).toBe(true);
      }),
    ),
  );

  it.effect("bounds long lines and batches and counts omitted lines", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        const events = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* child.stdout("x".repeat(16_000) + "\n" + "line\n".repeat(100));
        yield* child.finish(0);
        const [final] = yield* Fiber.join(events);
        expect(final?.notification.outcome).toBe("completed");
        expect(final?.notification.detail?.length).toBeLessThan(8_050);
        expect(final?.notification.detail).toContain("[line truncated]");
        expect(final?.notification.detail).toMatch(/\[\d+ lines omitted\]/);
      }),
    ),
  );

  it.effect("a flood of output keeps its start and its last lines, where the result is", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        const events = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        const lines = Array.from({ length: 300 }, (_, index) => `test ${index} passed`);
        yield* child.stdout(`${lines.join("\n")}\nTests: 3 failed\n`);
        yield* child.finish(1);
        const detail = (yield* Fiber.join(events))[0]!.notification.detail!.split("\n");
        expect(detail[0]).toBe("test 0 passed");
        expect(detail.at(-1)).toBe("Tests: 3 failed");
        expect(detail).toHaveLength(51);
        // The note stands where the lines are missing.
        const gap = detail.indexOf("[251 lines omitted]");
        expect(detail[gap - 1]).toBe(`test ${gap - 1} passed`);
        expect(detail[gap + 1]).toBe(`test ${gap + 251} passed`);
      }),
    ),
  );

  it.effect.each([undefined, "^never$", false] as const)(
    "a command that prints a lot runs to its own end (wakeOn=%s)",
    (wakeOn) =>
      withMonitor((service, child) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, ...(wakeOn === undefined ? {} : { wakeOn }) });
          const events = yield* service.events.pipe(
            Stream.takeUntil((event) => event.notification.outcome !== "updated"),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* child.stdout("noise\n".repeat(10_001));
          yield* child.stdout("x".repeat(1_100_000) + "\n");
          expect(child.released()).toBe(false);
          yield* child.stdout("done\n");
          yield* child.finish(0);
          expect((yield* Fiber.join(events)).at(-1)?.notification).toMatchObject({
            outcome: "completed",
            summary: "Build: exited with code 0",
          });
        }),
      ),
  );

  it.effect("a command that keeps printing wakes less and less often, and loses no line", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        const wakes: Array<{ readonly at: number; readonly lines: ReadonlyArray<string> }> = [];
        yield* service.events.pipe(
          Stream.runForEach((event) =>
            Effect.map(Clock.currentTimeMillis, (at) => {
              wakes.push({ at, lines: event.notification.detail!.split("\n") });
            }),
          ),
          Effect.forkChild,
        );
        const step = (n: number) =>
          child.stdout(`step ${n}\n`).pipe(Effect.andThen(TestClock.adjust("1500 millis")));
        for (let n = 0; n < 200; n++) yield* step(n);
        yield* TestClock.adjust("1 minute");
        expect(child.released()).toBe(false);
        // Five minutes of it: about one wake a minute, after a few quick ones.
        expect(wakes.length).toBeLessThan(12);
        expect(wakes.flatMap(({ lines }) => lines)).toEqual(
          Array.from({ length: 200 }, (_, n) => `step ${n}`),
        );
        // After a quiet stretch the next line is news again and goes out at once.
        yield* TestClock.adjust("10 minutes");
        const seen = wakes.length;
        const printedAt = yield* Clock.currentTimeMillis;
        yield* step(200);
        expect(wakes).toHaveLength(seen + 1);
        expect(wakes.at(-1)!.at - printedAt).toBe(1_000);
      }),
    ),
  );

  it.effect("a matched line still held back goes out with the exit", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, wakeOn: "^saved" });
        const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
        yield* service.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkChild,
        );
        yield* child.stdout("saved 1\n");
        yield* TestClock.adjust("1 second");
        expect((yield* Queue.take(events)).notification.detail).toBe("saved 1");
        yield* child.stdout("saved 2\n" + "other\n".repeat(2_000));
        yield* child.finish(0);
        const { notification } = yield* Queue.take(events);
        expect(notification.outcome).toBe("completed");
        expect(notification.detail).toMatch(/^saved 2\n/);
      }),
    ),
  );

  it.effect(
    "asked-for wakeOn lines that keep coming wait ten seconds at most, and do not wake each time",
    () =>
      withMonitor((service, child) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn: "^MILESTONE" });
          const wakes: Array<{ readonly at: number; readonly detail: string }> = [];
          yield* service.events.pipe(
            Stream.runForEach((event) =>
              Effect.map(Clock.currentTimeMillis, (at) => {
                wakes.push({ at, detail: event.notification.detail ?? "" });
              }),
            ),
            Effect.forkChild,
          );
          for (let i = 1; i <= 40; i++) {
            yield* child.stdout(`MILESTONE ${i}\n`);
            yield* TestClock.adjust("1500 millis");
          }
          expect(wakes.length).toBeLessThan(15);
          const before = wakes.length;
          yield* child.stdout("MILESTONE 41\n");
          yield* TestClock.adjust("11 seconds");
          expect(wakes.slice(before).some((wake) => wake.detail.includes("MILESTONE 41"))).toBe(
            true,
          );
        }),
      ),
  );

  it.effect("silence notices are marked urgent so delivery never holds them behind backoff", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start({ ...input, silenceMs: 60_000 });
        const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
        yield* service.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkChild,
        );
        yield* child.stdout("starting\n");
        yield* TestClock.adjust("1 second");
        expect((yield* Queue.take(events)).urgent).toBeUndefined();
        yield* TestClock.adjust("60 seconds");
        const stuck = yield* Queue.take(events);
        expect(stuck.notification.summary).toContain("no output for 1 min");
        expect(stuck.urgent).toBe(true);
      }),
    ),
  );

  it.effect("output still being saved when the command ends is delivered before the end", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-slow-save-" });
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let slow = false;
      yield* withMonitor(
        (service, child) =>
          Effect.gen(function* () {
            yield* service.start(input);
            const events = yield* service.events.pipe(
              Stream.takeUntil((event) => event.notification.outcome !== "updated"),
              Stream.runCollect,
              Effect.forkChild,
            );
            slow = true;
            yield* child.stdout("the answer is 42\n");
            yield* TestClock.adjust("1 second");
            yield* Deferred.await(saving);
            yield* child.finish(0);
            // Let the exit reach the monitor while the save still waits for the disk.
            for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
            slow = false;
            yield* Deferred.succeed(release, undefined);
            expect(
              (yield* Fiber.join(events)).map(({ notification }) => [
                notification.summary,
                notification.detail,
              ]),
            ).toEqual([
              ["Build: output", "the answer is 42"],
              ["Build: exited with code 0", undefined],
            ]);
          }),
        undefined,
        Effect.suspend(() =>
          slow
            ? Effect.andThen(Deferred.succeed(saving, undefined), Deferred.await(release))
            : Effect.void,
        ),
      ).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), home)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("persists the output hashes when a restartable watcher keeps printing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-wake-gap-" });
      yield* withMonitor((service, child) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, restartable: true });
          const events = yield* service.events.pipe(
            Stream.takeUntil((event) => event.notification.outcome !== "updated"),
            Stream.runCollect,
            Effect.forkChild,
          );
          const lines = Array.from({ length: 31 }, (_, i) => `line ${i}`);
          for (const line of lines) {
            yield* child.stdout(`${line}\n`);
            yield* TestClock.adjust("1 second");
          }
          yield* child.finish(0);
          expect(
            (yield* Fiber.join(events)).flatMap(
              ({ notification }) => notification.detail?.split("\n") ?? [],
            ),
          ).toEqual(lines);
          const config = yield* ServerConfig.ServerConfig;
          const journal = JSON.parse(
            yield* fs.readFileString(path.join(config.stateDir, "monitors.json")),
          ) as { monitors: Array<{ delivered: string[] }> };
          expect(journal.monitors[0]?.delivered).toHaveLength(31);
        }),
      ).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), home)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps persistent monitors past the default timeout and stops them explicitly", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        const { monitorId } = yield* service.start({ ...input, persistent: true });
        yield* TestClock.adjust("2 hours");
        expect(yield* service.list(threadId)).toHaveLength(1);
        expect(yield* service.stop(threadId, monitorId)).toBe(true);
        expect(yield* service.stop(threadId, monitorId)).toBe(false);
        expect(child.released()).toBe(true);
        const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        expect(event?.notification.outcome).toBe("cancelled");
      }),
    ),
  );

  it.effect("enforces thread ownership, per-thread limits and idempotency", () =>
    withMonitor((service) =>
      Effect.gen(function* () {
        const started = yield* service.start({ ...input, clientRequestId: "retry" });
        expect(yield* service.start({ ...input, clientRequestId: "retry" })).toEqual(started);
        expect(
          (yield* service
            .start({ ...input, command: "other", clientRequestId: "retry" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-request");
        expect(
          (yield* service.stop(ThreadId.make("other"), started.monitorId).pipe(Effect.flip)).reason,
        ).toBe("not-found");
        yield* Effect.forEach(Array.from({ length: 7 }), () => service.start(input));
        expect((yield* service.start(input).pipe(Effect.flip)).reason).toBe("limit");
        yield* service.start({ ...input, threadId: ThreadId.make("other") });
        yield* service.stopThread(threadId);
        expect(yield* service.list(threadId)).toEqual([]);
      }),
    ),
  );

  it.effect("tells apart a repeated request and one whose monitor is already over", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        const request = { ...input, clientRequestId: "check" };
        const started = yield* service.start(request);
        yield* child.finish(1);
        const [end] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        // Its result is still on the way, so this can be the retry of a lost answer.
        expect(yield* service.start(request)).toEqual(started);
        yield* service.acknowledge(end!);
        // The agent has the result and means another run, which would never wake it.
        expect(yield* service.start(request)).toEqual({ ...started, ended: true });
        expect(yield* service.list(threadId)).toEqual([]);
      }),
    ),
  );

  it.effect("invalidates pending output and final events when a thread stops", () =>
    withMonitor((service, child) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* child.stdout("status\n");
        yield* TestClock.adjust("1 second");
        yield* service.stopThread(threadId);
        const events = yield* service.events.pipe(Stream.take(2), Stream.runCollect);
        expect(events.every((event) => !service.canDeliver(event))).toBe(true);
        expect(child.released()).toBe(true);
      }),
    ),
  );

  it.effect("releases monitor processes when the server scope closes", () =>
    Effect.gen(function* () {
      const child = yield* makeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* MonitorService.MonitorService;
          yield* service.start(input);
        }).pipe(
          Effect.provide(
            MonitorService.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  ChildProcessSpawner.ChildProcessSpawner,
                  ChildProcessSpawner.make(() =>
                    Effect.acquireRelease(Effect.succeed(child.handle), () => child.release),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      expect(child.released()).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
