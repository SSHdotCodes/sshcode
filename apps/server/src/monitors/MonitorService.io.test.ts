import { CommandId } from "@t3tools/contracts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MonitorError, ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { systemError } from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DurableJobProcess from "./DurableJobProcess.ts";
import * as MonitorService from "./MonitorService.ts";
import type * as WakeMatcher from "./WakeMatcher.ts";

const threadId = ThreadId.make("monitor-io");
const input = {
  threadId,
  cwd: "/checkout/nested",
  requestNamespace: "test",
  command: "build",
  description: "Build",
  durable: true,
};
type Read = Effect.Success<ReturnType<DurableJobProcess.DurableJobProcess["Service"]["read"]>>;
/** A matcher's real worker may start at any moment; this one never does. */
const NEVER_STARTS = "^never starts";
vi.mock("./WakeMatcher.ts", async (original) => {
  const real = await original<typeof WakeMatcher>();
  return {
    ...real,
    make: (source: string) =>
      source === NEVER_STARTS
        ? Effect.fail(new MonitorError({ reason: "match" }))
        : real.make(source),
  };
});
const fixture = Effect.gen(function* () {
  let jobMemory: { unit: string } | undefined;
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-io-" });
  const attempts = yield* Queue.unbounded<{
    operation: "start" | "read" | "stop" | "adopt" | "storage";
    pid?: number;
  }>();
  const records = new Map<
    number,
    {
      job: DurableJobProcess.DurableJob;
      read: Deferred.Deferred<Read, MonitorError>;
      stop: Deferred.Deferred<void>;
      stopGate?: Deferred.Deferred<void>;
      failStop: boolean;
      failAdopt: boolean;
      stopped: boolean;
      releases: number;
    }
  >();
  let failWrites = false;
  let failReads = false;
  let failStarts = false;
  let hangWrites = false;
  /** A full disk still makes the file, and leaves it empty. */
  let failKeys = false;
  let failOpens = false;
  let startGate: Deferred.Deferred<void> | undefined;
  const journals = yield* Queue.unbounded<unknown>();
  const jobs = DurableJobProcess.DurableJobProcess.of({
    adopt: () => Effect.die("unused"),
    start: ({ directory }) =>
      Effect.gen(function* () {
        if (failStarts) return yield* new MonitorError({ reason: "spawn" });
        const job = {
          ...(jobMemory ? { memory: jobMemory } : {}),
          pid: records.size + 100,
          startTime: "test",
          logPath: `${directory}/output.log`,
          exitPath: `${directory}/exit`,
          gatePath: `${directory}/start`,
          offset: 0,
          partial: "",
        };
        records.set(job.pid, {
          job,
          read: yield* Deferred.make<Read, MonitorError>(),
          stop: yield* Deferred.make<void>(),
          failStop: false,
          failAdopt: false,
          stopped: false,
          releases: 0,
        });
        yield* Queue.offer(attempts, { operation: "start", pid: job.pid });
        if (startGate !== undefined) yield* Deferred.await(startGate);
        return job;
      }),
    release: (job) =>
      Effect.gen(function* () {
        yield* Queue.offer(attempts, { operation: "adopt", pid: job.pid });
        const record = records.get(job.pid)!;
        if (record.failAdopt) return yield* new MonitorError({ reason: "adopt" });
        record.releases++;
      }),
    alive: (job) => Effect.sync(() => !records.get(job.pid)!.stopped),
    read: (job) =>
      Queue.offer(attempts, { operation: "read", pid: job.pid }).pipe(
        Effect.andThen(Deferred.await(records.get(job.pid)!.read)),
      ),
    tail: () => Effect.succeed("last line"),
    stop: (job) =>
      Effect.gen(function* () {
        const record = records.get(job.pid)!;
        yield* Queue.offer(attempts, { operation: "stop", pid: job.pid });
        if (record.failStop) return yield* new MonitorError({ reason: "stop" });
        if (record.stopGate !== undefined) yield* Deferred.await(record.stopGate);
        record.stopped = true;
        yield* Deferred.succeed(record.stop, undefined);
      }),
  });
  const storage = {
    ...fs,
    readFileString: (...args: Parameters<typeof fs.readFileString>) =>
      Effect.suspend(() =>
        failReads && args[0].endsWith("monitors.json")
          ? Effect.fail(
              systemError({ _tag: "Unknown", module: "FileSystem", method: "readFileString" }),
            )
          : fs.readFileString(...args),
      ),
    rename: (from: string, to: string) =>
      Effect.gen(function* () {
        const journal = to.endsWith("monitors.json") ? yield* fs.readFileString(from) : undefined;
        yield* fs.rename(from, to);
        if (journal !== undefined) yield* Queue.offer(journals, JSON.parse(journal));
      }),
    open: (...args: Parameters<typeof fs.open>) => {
      const failed = Effect.fail(
        systemError({ _tag: "Unknown", module: "FileSystem", method: "open" }),
      );
      if (failOpens) return failed;
      const file = fs.open(...args);
      return failKeys
        ? Effect.map(file, (opened) => Object.create(opened, { writeAll: { value: () => failed } }))
        : file;
    },
    writeFileString: (...args: Parameters<typeof fs.writeFileString>) =>
      Effect.gen(function* () {
        if (failWrites && args[0].endsWith("monitors.json.partial")) {
          yield* Queue.offer(attempts, { operation: "storage" });
          return yield* Effect.fail(
            systemError({ _tag: "Unknown", module: "FileSystem", method: "writeFileString" }),
          );
        }
        if (hangWrites && args[0].endsWith("monitors.json.partial")) return yield* Effect.never;
        return yield* fs.writeFileString(...args);
      }),
  };
  const run = <A, E, R>(
    body: (service: MonitorService.MonitorService["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Effect.flatMap(MonitorService.MonitorService, body).pipe(
      Effect.scoped,
      Effect.provide(
        MonitorService.layerWithJobs.pipe(
          Layer.provide(Layer.succeed(DurableJobProcess.DurableJobProcess, jobs)),
        ),
      ),
      Effect.provideService(FileSystem.FileSystem, storage),
      Effect.provide(ServerConfig.layerTest(process.cwd(), base)),
    );
  const nextAttempt = (operation: "start" | "read" | "stop" | "adopt" | "storage", pid?: number) =>
    Effect.gen(function* () {
      while (true) {
        const attempt = yield* Queue.take(attempts);
        if (attempt.operation === operation && (pid === undefined || attempt.pid === pid)) return;
      }
    });
  return {
    run,
    records,
    nextAttempt,
    scopedJob: (unit: string) => {
      jobMemory = { unit };
    },
    setStartGate: (gate: Deferred.Deferred<void>) => {
      startGate = gate;
    },
    clearAttempts: Queue.clear(attempts),
    /** Every journal that reaches the disk from now on. */
    savedJournals: Queue.clear(journals).pipe(Effect.as(journals)),
    failReads: (fail: boolean) => {
      failReads = fail;
    },
    failWrites: (fail: boolean) => {
      failWrites = fail;
    },
    hangWrites: (hang: boolean) => {
      hangWrites = hang;
    },
    failStarts: (fail: boolean) => {
      failStarts = fail;
    },
    failOpens: (fail: boolean) => {
      failOpens = fail;
    },
    failKeys: (fail: boolean) => {
      failKeys = fail;
    },
    fs,
    base,
  };
});
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect(
  "a durable exit 0 warns both the agent and the row, even on replay after the scope is gone",
  () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        f.scopedJob("t3code-job-test.scope");
        yield* f.run((service) => service.start(input));
        const record = [...f.records.values()][0]!;
        yield* Deferred.succeed(record.read, { output: "", offset: 0, end: true, exitCode: 0 });
        const recover = f.run((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const [message] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            return message!;
          }),
        );
        const event = yield* recover.pipe(
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            jobOom: ({ unit }) =>
              Effect.succeed(
                !record.stopped && unit === "t3code-job-test.scope" ? "job" : undefined,
              ),
          }),
        );
        const warning = "Linux closed a program of this job because memory ran out.";
        expect(event.text).toContain(warning);
        expect(event.text).toContain("exited with code 0");
        expect(event.notification.summary).toContain(warning);
        expect(event.notification.outcome).toBe("failed");
        expect((yield* recover).text).toBe(event.text);
      }),
    ),
);

it.effect.each([
  [undefined, 0],
  [undefined, 7],
  [false, 0],
  [false, 7],
  ["^ready", 0],
  ["^ready", 7],
] as const)("durable monitors retain their wake behavior (wakeOn=%s, code=%s)", ([wakeOn, code]) =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, ...(wakeOn === undefined ? {} : { wakeOn }) });
          yield* f.nextAttempt("read");
          const record = [...f.records.values()][0]!;
          const feed = (output: string, exitCode?: number) =>
            Effect.gen(function* () {
              const waiting = record.read;
              record.read = yield* Deferred.make<Read, MonitorError>();
              yield* Deferred.succeed(waiting, {
                output,
                offset: output.length,
                end: exitCode !== undefined,
                exitCode,
              });
            });
          const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
          yield* service.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkChild,
          );
          yield* feed("progress\n");
          yield* f.nextAttempt("read");
          yield* TestClock.adjust("3 minutes");
          expect(yield* Queue.size(events)).toBe(0);
          yield* feed("ready milestone\n");
          yield* f.nextAttempt("read");
          if (typeof wakeOn === "string") {
            expect((yield* Queue.take(events)).notification).toMatchObject({
              outcome: "updated",
              detail: "ready milestone",
            });
          } else {
            expect(yield* Queue.size(events)).toBe(0);
          }
          yield* feed("unmatched final\n", code);
          const end = yield* Queue.take(events);
          expect(end.notification).toMatchObject({
            outcome: code === 0 ? "completed" : "failed",
            summary: `Build: exited with code ${code}`,
          });
          expect(end.notification.detail).toContain("Log:");
          yield* service.acknowledge(end);
        }),
      );
    }),
  ),
);

it.effect("durable jobs leave the eight watchers alone and only stop at a far guard", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(4_194_300),
            stdin: Sink.drain,
            stdout: Stream.never,
            stderr: Stream.never,
            all: Stream.never,
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.never,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );
      yield* f
        .run((service) =>
          Effect.gen(function* () {
            const watcher = { ...input, durable: false };
            yield* Effect.forEach(Array.from({ length: 64 }), () => service.start(input));
            yield* Effect.forEach(Array.from({ length: 8 }), () => service.start(watcher));
            expect(yield* service.list(threadId)).toHaveLength(72);
            const watchers = yield* service.start(watcher).pipe(Effect.flip);
            expect(watchers.reason).toBe("limit");
            expect(watchers.message).toContain("8 monitors");
            expect(watchers.message).toContain("monitor_stop");
            expect(watchers.message).toContain("durable:true");
            const jobs = yield* service.start(input).pipe(Effect.flip);
            expect(jobs.reason).toBe("limit");
            expect(jobs.message).toContain("64 durable jobs");
            expect(jobs.message).toContain("monitor_stop");
            // Another chat has its own.
            yield* service.start({ ...input, threadId: ThreadId.make("monitor-io-2") });
          }),
        )
        .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    }),
  ),
);

it.effect("wakes for a matching durable log line larger than the notification budget", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn: "^READY" });
          yield* f.nextAttempt("read");
          yield* TestClock.adjust("6 seconds");
          const record = [...f.records.values()][0]!;
          const first = record.read;
          record.read = yield* Deferred.make<Read, MonitorError>();
          const output = "READY " + "x".repeat(2_000) + "\n";
          yield* Deferred.succeed(first, {
            output,
            offset: output.length,
            end: false,
            exitCode: undefined,
          });
          yield* f.nextAttempt("read");
          yield* Deferred.succeed(record.read, {
            output: "",
            offset: output.length,
            end: true,
            exitCode: 0,
          });
          const [notice] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(notice?.notification.outcome).toBe("updated");
          expect(notice?.notification.detail).toMatch(/^READY .* \[line truncated\]$/);
          expect(notice?.notification.detail?.length).toBeLessThanOrEqual(1_500);
        }),
      );
    }),
  ),
);

it.effect.each(["timed out", "stopped"] as const)(
  "tells a match that was still held back when the job %s",
  (end) =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.run((service) =>
          Effect.gen(function* () {
            const { monitorId } = yield* service.start({
              ...input,
              wakeOn: "^READY",
              timeoutMs: 10_000,
            });
            yield* f.nextAttempt("read");
            const record = [...f.records.values()][0]!;
            const waiting = record.read;
            record.read = yield* Deferred.make<Read, MonitorError>();
            // Sooner than the five seconds between two wakes, and the log goes on after it.
            yield* TestClock.adjust("2 seconds");
            const output = "READY at port 80\nnoise\n";
            yield* Deferred.succeed(waiting, {
              output,
              offset: output.length,
              end: false,
              exitCode: undefined,
            });
            yield* f.nextAttempt("read");
            if (end === "stopped") yield* service.stop(threadId, monitorId);
            else yield* TestClock.adjust("14 seconds");
            const [last] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(last?.notification.summary).toBe(`Build: ${end}`);
            expect(last?.notification.detail).toMatch(/last line\nREADY at port 80$/);
          }),
        );
      }),
    ),
);

it.effect.each([false, true])(
  "a new provider session retries a durable start (legacy receipt: %s)",
  (legacyReceipt) =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        const request = { ...input, clientRequestId: "build:1" };
        const first = yield* f.run((service) => service.start(request));
        if (legacyReceipt) {
          const path = `${f.base}/userdata/monitors.json`;
          const journal = JSON.parse(yield* f.fs.readFileString(path));
          journal.monitors[0].requestKey = "10:monitor-io4:test7:build:1";
          yield* f.fs.writeFileString(path, JSON.stringify(journal));
        }
        yield* f.run((service) =>
          Effect.gen(function* () {
            const retry = { ...request, requestNamespace: "new-session" };
            expect(yield* service.start(retry)).toEqual(first);
            yield* service.recover(() => Effect.succeed("ok"));
            expect(yield* service.start(retry)).toEqual(first);
            expect(f.records.size).toBe(1);
            const conflict = yield* service
              .start({ ...retry, command: "different" })
              .pipe(Effect.flip);
            expect(conflict.reason).toBe("invalid-request");
          }),
        );
      }),
    ),
);

it.effect("a retry after delivery and switch-off cannot repeat a paid command", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const request = { ...input, clientRequestId: "build:1" };
      const first = yield* f
        .run((service) =>
          Effect.gen(function* () {
            const [start, retry] = yield* Effect.all(
              [service.start(request), service.start(request)],
              {
                concurrency: 2,
              },
            );
            expect(retry).toEqual(start);
            const record = [...f.records.values()][0]!;
            yield* Deferred.succeed(record.read, {
              output: "done",
              offset: 4,
              end: true,
              exitCode: 0,
            });
            const exit = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            yield* service.acknowledge(exit);
            return start;
          }),
        )
        .pipe(Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: "1" }));
      for (const enabled of ["1", "0"]) {
        yield* f
          .run((service) =>
            Effect.gen(function* () {
              const retry = { ...request, requestNamespace: "another-session" };
              expect(yield* service.start(retry)).toEqual({ ...first, untracked: true });
              expect(service.hasOpenWork(threadId)).toBe(false);
              // A new session rarely words its retry the same way: it hears of the earlier run too.
              const { durable: _durable, ...plain } = retry;
              for (const changed of [
                { ...retry, description: "Build again" },
                { ...retry, command: "another" },
                plain,
                { ...plain, restartable: true },
              ]) {
                expect(yield* service.start(changed)).toEqual({ ...first, untracked: true });
              }
              expect(f.records.size).toBe(1);
            }),
          )
          .pipe(Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: enabled }));
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  ),
);

it.effect("a start that failed before its command ran can be tried again with its key", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const request = { ...input, clientRequestId: "build" };
      yield* f.run((service) =>
        Effect.gen(function* () {
          for (const [fail, reason] of [
            [f.failKeys, "storage"],
            [f.failStarts, "spawn"],
            [f.failWrites, "storage"],
          ] as const) {
            fail(true);
            expect((yield* service.start(request).pipe(Effect.flip)).reason).toBe(reason);
            fail(false);
          }
          const started = yield* service.start(request);
          expect(started).not.toHaveProperty("untracked");
          const released = () => [...f.records.values()].map((record) => record.releases);
          expect(released()).toEqual([0, 1]);
          // The plain retry of a running job is told how to follow it, not that it is over.
          const { durable: _durable, ...plain } = request;
          expect((yield* service.start(plain).pipe(Effect.flip)).reason).toBe("invalid-request");
          yield* service.stopThread(threadId);

          // Opening the gate failed, or only looked like it: that command may have run.
          const unclear = { ...request, clientRequestId: "unclear" };
          const gate = yield* Deferred.make<void>();
          f.setStartGate(gate);
          const start = yield* service
            .start(unclear)
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          while (f.records.size < 3) yield* Effect.yieldNow;
          [...f.records.values()][2]!.failAdopt = true;
          yield* Deferred.succeed(gate, undefined);
          expect((yield* Fiber.join(start)).reason).toBe("adopt");
          expect(yield* service.start(unclear)).toMatchObject({ untracked: true });
          // A bad moment on a later try must not free the key of the earlier one.
          f.failOpens(true);
          expect((yield* service.start(unclear).pipe(Effect.flip)).reason).toBe("storage");
          f.failOpens(false);
          expect(yield* service.start(unclear)).toMatchObject({ untracked: true });
          expect(f.records.size).toBe(3);
        }),
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: "1" }),
    ),
  ),
);

it.effect(
  "a Stop is on disk before the signal, and a hanging disk does not hold the signal up",
  () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.run((service) =>
          Effect.gen(function* () {
            // Without a key: every job stays stopped, not only the ones that can be retried.
            yield* service.start(input);
            yield* f.nextAttempt("read", 100);
            const saved = yield* f.savedJournals;
            const held = yield* Deferred.make<void>();
            [...f.records.values()][0]!.stopGate = held;
            const stopping = yield* Effect.forkChild(service.stopThread(threadId));
            yield* f.nextAttempt("stop", 100);
            const beforeSignal = yield* Queue.clear(saved);
            yield* Deferred.succeed(held, undefined);
            yield* Fiber.join(stopping);
            expect(beforeSignal).toEqual([
              expect.objectContaining({
                monitors: [expect.objectContaining({ stopRequested: true })],
              }),
            ]);

            yield* service.start(input);
            yield* f.nextAttempt("read", 101);
            f.hangWrites(true);
            yield* Effect.forkChild(service.stopThread(threadId));
            const signalled = yield* Effect.forkChild(f.nextAttempt("stop", 101));
            yield* TestClock.adjust("300 millis");
            expect(signalled.pollUnsafe()).toBeDefined();
            f.hangWrites(false);
            yield* TestClock.adjust("1 minute");

            // With a full disk the Stop only stays in memory. Recovery finishes it, and never adopts.
            const started = yield* service.start(input);
            yield* f.nextAttempt("read", 102);
            f.failWrites(true);
            const refused = yield* service
              .stop(threadId, started.monitorId)
              .pipe(Effect.flip, Effect.forkChild);
            // The Stop itself, then its result, which is tried three times.
            yield* f.nextAttempt("storage");
            yield* f.nextAttempt("storage");
            for (let retry = 0; retry < 2; retry++) {
              yield* TestClock.adjust("1 second");
              yield* f.nextAttempt("storage");
            }
            expect((yield* Fiber.join(refused)).reason).toBe("storage");
            f.failWrites(false);
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: "0" }),
      ),
    ),
);

it.effect("an unreadable reservation cannot launch again or block another chat", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const request = { ...input, clientRequestId: "../../run" };
      const directory = `${f.base}/userdata/job-requests`;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start(request);
          yield* service.stopThread(threadId);
        }),
      );
      const keys = yield* f.fs.readDirectory(directory);
      expect(keys).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
      const file = `${directory}/${keys[0]}`;
      expect(yield* f.fs.readFileString(file)).not.toContain(request.command);
      yield* f.fs.writeFileString(file, "{");
      yield* f.run((service) =>
        Effect.gen(function* () {
          expect((yield* service.start(request).pipe(Effect.flip)).reason).toBe("storage");
          expect(f.records.size).toBe(1);
          const other = ThreadId.make("other");
          yield* service.start({ ...request, threadId: other });
          expect(f.records.size).toBe(2);
          yield* service.stopThread(other);
        }),
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: "1" }),
    ),
  ),
);

it.effect("leaves new request IDs alone when switched off", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, clientRequestId: "normal" });
          yield* service.stopThread(threadId);
        }),
      );
      expect(yield* f.fs.exists(`${f.base}/userdata/job-requests`)).toBe(false);
    }).pipe(Effect.provideService(HostProcess.Environment, { T3CODE_RESTART_JOBS: "0" })),
  ),
);

it.effect("protects running and recoverable job cwd ancestors, but not sibling paths", () =>
  provide(
    Effect.gen(function* () {
      const { run, nextAttempt } = yield* fixture;
      const started = yield* run((service) =>
        Effect.gen(function* () {
          const started = yield* service.start(input);
          yield* nextAttempt("read");
          expect(service.ownsCwd("/checkout")).toBe(true);
          expect(service.ownsCwd("/checkout/nested")).toBe(true);
          expect(service.ownsCwd("/check")).toBe(false);
          expect(service.ownsCwd("/checkout/nested/child")).toBe(false);
          return started;
        }),
      );
      yield* run((service) =>
        Effect.gen(function* () {
          // No provider session or adoption is needed to keep the saved job's checkout.
          expect(service.ownsCwd("/checkout")).toBe(true);
          yield* service.stop(threadId, started.monitorId);
          expect(service.ownsCwd("/checkout")).toBe(false);
        }),
      );
    }),
  ),
);

it.effect.each(["blocked", "failed"] as const)(
  "stop kills a job independently of a %s log read",
  (mode) =>
    provide(
      Effect.gen(function* () {
        const { run, records, nextAttempt } = yield* fixture;
        yield* run((service) =>
          Effect.gen(function* () {
            const started = yield* service.start(input);
            yield* nextAttempt("read");
            const record = [...records.values()][0]!;
            if (mode === "failed")
              yield* Deferred.fail(record.read, new MonitorError({ reason: "read" }));
            expect(yield* service.stop(threadId, started.monitorId)).toBe(true);
            expect(record.stopped).toBe(true);
            expect(yield* service.list(threadId)).toEqual([]);
          }),
        );
      }),
    ),
);

it.effect("a slow shutdown does not hold global monitor admission", () =>
  provide(
    Effect.gen(function* () {
      const { run, records, nextAttempt } = yield* fixture;
      yield* run((service) =>
        Effect.gen(function* () {
          const first = yield* service.start(input);
          yield* nextAttempt("read");
          const record = [...records.values()][0]!;
          record.stopGate = yield* Deferred.make<void>();
          const stopping = yield* service.stop(threadId, first.monitorId).pipe(Effect.forkChild);
          yield* nextAttempt("stop");
          const second = yield* service.start({ ...input, threadId: ThreadId.make("other") });
          expect(second.monitorId).not.toBe(first.monitorId);
          yield* Deferred.succeed(record.stopGate, undefined);
          expect(yield* Fiber.join(stopping)).toBe(true);
          yield* service.stop(ThreadId.make("other"), second.monitorId);
        }),
      );
    }),
  ),
);

it.effect("stop returns a bounded storage failure and retains the completion for recovery", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          const started = yield* service.start(input);
          yield* f.nextAttempt("read");
          const record = [...f.records.values()][0]!;
          f.failWrites(true);
          const stopping = yield* service
            .stop(threadId, started.monitorId)
            .pipe(Effect.flip, Effect.forkChild);
          // The Stop is saved first, then its result.
          yield* f.nextAttempt("storage");
          yield* f.nextAttempt("storage");
          expect(record.stopped).toBe(true);
          // Each retry includes a real filesystem step before its next clock wait.
          for (let retry = 0; retry < 2; retry++) {
            yield* TestClock.adjust("1 second");
            yield* f.nextAttempt("storage");
          }
          expect((yield* Fiber.join(stopping)).reason).toBe("storage");
          expect(service.hasOpenWork(threadId)).toBe(true);
          f.failWrites(false);
          yield* service.recover(() => Effect.succeed("ok"));
          // Recovery finishes the Stop. A stopped job never told its chat anything.
          expect(service.hasOpenWork(threadId)).toBe(false);
        }),
      );
    }),
  ),
);

it.effect.each(["the disk has room again", "the server stops"] as const)(
  "a told result whose save failed is saved once %s, so a restart does not tell it again",
  (when) =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.run((service) =>
          Effect.gen(function* () {
            yield* service.start(input);
            yield* f.nextAttempt("read");
            const [record] = f.records.values();
            yield* Deferred.succeed(record!.read, {
              output: "",
              offset: 0,
              end: true,
              exitCode: 0,
            });
            const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            expect(event.notification.outcome).toBe("completed");
            f.failWrites(true);
            yield* service.acknowledge(event);
            f.failWrites(false);
            if (when === "the server stops") return;
            const writes = yield* f.savedJournals;
            yield* TestClock.adjust("1 minute");
            expect(yield* Queue.take(writes)).toMatchObject({ monitors: [] });
          }),
        );
        yield* f.run((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
      }),
    ),
);

it.effect("a chat that lost full access hears why its job was stopped, also after a crash", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const { logPath } = yield* f.run((service) => service.start(input));
      const [record] = f.records.values();
      // The first server ends before the chat has the message.
      const told = yield* Effect.forEach(["cut", "delivered"], (life) =>
        f.run((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("denied"));
            expect(record!.stopped).toBe(true);
            const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            if (life === "delivered") yield* service.acknowledge(event);
            return event;
          }),
        ),
      );
      expect(told[0]!.notification).toEqual({
        source: { kind: "monitor" },
        outcome: "failed",
        summary: "Build: stopped because this chat no longer has full access",
        detail: `Log: ${logPath}`,
      });
      expect(told[1]).toMatchObject({
        sequence: told[0]!.sequence,
        notification: told[0]!.notification,
      });
      yield* f.run((service) => {
        expect(service.hasOpenWork(threadId)).toBe(false);
        return Effect.void;
      });
    }),
  ),
);

it.effect.each(["adopt", "stop"] as const)(
  "recovery isolates an entry's %s failure and retries it",
  (operation) =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.run((service) =>
          Effect.gen(function* () {
            yield* service.start(input);
            yield* service.start({ ...input, cwd: "/other-checkout" });
          }),
        );
        yield* f.clearAttempts;
        const [first, second] = [...f.records.values()];
        first!.failAdopt = operation === "adopt";
        first!.failStop = operation === "stop";
        yield* f.run((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed(operation === "stop" ? "denied" : "ok"));
            expect(operation === "adopt" ? second!.releases : Number(second!.stopped)).toBe(
              operation === "adopt" ? 2 : 1,
            );
            expect(service.ownsCwd("/checkout")).toBe(true);
            first!.failAdopt = false;
            first!.failStop = false;
            yield* TestClock.adjust("1 second");
            yield* f.nextAttempt(operation, first!.job.pid);
            if (operation === "adopt") {
              yield* f.nextAttempt("read", first!.job.pid);
              expect(first!.releases).toBe(2);
              yield* service.stopThread(threadId);
            } else {
              yield* Deferred.await(first!.stop);
              yield* service.recover(() => Effect.succeed("gone"));
              expect(first!.stopped).toBe(true);
            }
          }),
        );
      }),
    ),
);

it.live("a pathological wakeOn is disabled without stopping the durable job", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          const started = yield* service.start({ ...input, wakeOn: "(a+)+$" });
          yield* f.nextAttempt("read");
          const record = [...f.records.values()][0]!;
          yield* Deferred.succeed(record.read, {
            output: `${"a".repeat(7_900)}!\n`,
            offset: 7_902,
            end: true,
            exitCode: undefined,
          });
          const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
          expect(event.notification.summary).toBe("Build: wakeOn disabled");
          expect(record.stopped).toBe(false);
          expect(yield* service.stop(threadId, started.monitorId)).toBe(true);
          expect(record.stopped).toBe(true);
        }),
      );
    }),
  ),
);

it.effect("says that wakeOn is off when its matcher cannot start", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn: NEVER_STARTS });
          const events = yield* collect(service);
          const disabled = yield* Queue.take(events);
          expect(disabled.notification.summary).toBe("Build: wakeOn disabled");
          yield* service.stopThread(threadId);
        }),
      );
    }),
  ),
);

it.effect("says how many matching lines a wake left out", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start({ ...input, wakeOn: "^(epoch|READY)" });
          yield* f.nextAttempt("read");
          const events = yield* collect(service);
          const feed = makeFeed(f);
          const epochs = Array.from({ length: 12 }, (_, index) => `epoch ${index}\n`);
          yield* feed(epochs.join(""));
          yield* TestClock.adjust("1 second");
          yield* feed("READY\n");
          yield* TestClock.adjust("5 seconds");
          yield* feed("noise\n");
          const wake = yield* Queue.take(events);
          expect(wake.notification.detail).toBe(
            `${epochs.slice(0, 10).join("")}[3 more in the log]`,
          );
          // The next batch counts from zero again.
          yield* TestClock.adjust("1 second");
          yield* feed("READY\n");
          yield* TestClock.adjust("5 seconds");
          yield* feed("noise\n");
          expect((yield* Queue.take(events)).notification.detail).toBe("READY");
          yield* service.stopThread(threadId);
        }),
      );
    }),
  ),
);

it.effect("holds the child result and protects its cwd during durable job admission", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const gate = yield* Deferred.make<void>();
      f.setStartGate(gate);
      yield* f.run((service) =>
        Effect.gen(function* () {
          const starting = yield* service.start(input).pipe(Effect.forkChild);
          yield* f.nextAttempt("start");
          const openDuringAdmission = service.hasOpenWork(threadId);
          expect(service.ownsCwd("/checkout")).toBe(true);
          yield* Deferred.succeed(gate, undefined);
          const result = yield* Fiber.join(starting);
          yield* service.stop(threadId, result.monitorId);
          expect(service.ownsCwd("/checkout")).toBe(false);
          expect(openDuringAdmission).toBe(true);
        }),
      );
    }),
  ),
);

it.effect("recovery retries are bounded and leave a failed entry recoverable", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) => service.start(input));
      yield* f.clearAttempts;
      const record = [...f.records.values()][0]!;
      record.failAdopt = true;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.clearAttempts;
          for (let attempt = 0; attempt < 3; attempt++) {
            yield* TestClock.adjust("1 second");
            yield* f.nextAttempt("adopt", record.job.pid);
          }
          yield* TestClock.adjust("1 minute");
          expect(yield* f.clearAttempts).toEqual([]);
          expect(service.ownsCwd("/checkout")).toBe(true);
          record.failAdopt = false;
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read", record.job.pid);
          expect(f.records.size).toBe(1);
          yield* service.stopThread(threadId);
        }),
      );
    }),
  ),
);

it.effect("thread stop cancels delivery despite log and notification I/O failures", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* f.nextAttempt("read");
          const record = [...f.records.values()][0]!;
          yield* Deferred.fail(record.read, new MonitorError({ reason: "read" }));
          f.failWrites(true);
          const stopping = yield* service.stopThread(threadId).pipe(Effect.forkChild);
          yield* f.nextAttempt("storage");
          expect(record.stopped).toBe(true);
          f.failWrites(false);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(stopping);
          const event = yield* service.events.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
          expect(service.canDeliver(event)).toBe(false);
          expect(service.hasOpenWork(threadId)).toBe(false);
        }),
      );
    }),
  ),
);

it.effect.each(["stop", "stopThread"] as const)(
  "%s wins while recovery checks a saved durable job's thread",
  (method) =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        const saved = yield* f.run((service) => service.start(input));
        yield* f.clearAttempts;
        const record = [...f.records.values()][0]!;
        const stopGate = yield* Deferred.make<void>();
        record.stopGate = stopGate;
        yield* f.run((service) =>
          Effect.gen(function* () {
            const checking = yield* Deferred.make<void>();
            const allow = yield* Deferred.make<"ok">();
            const recovery = yield* service
              .recover(() =>
                Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(allow))),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(checking);
            const stopping = yield* (
              method === "stop"
                ? service.stop(threadId, saved.monitorId).pipe(Effect.asVoid)
                : service.stopThread(threadId)
            ).pipe(Effect.forkChild);
            yield* f.nextAttempt("stop");
            yield* Deferred.succeed(allow, "ok");
            yield* Fiber.join(recovery);
            yield* Deferred.succeed(stopGate, undefined);
            yield* Fiber.join(stopping);
            expect(record.releases).toBe(1);
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
      }),
    ),
);

it.effect("a failed thread stop keeps cwd ownership and retries shutdown after restart", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* f.nextAttempt("read");
          const record = [...f.records.values()][0]!;
          record.failStop = true;
          yield* service.stopThread(threadId);
          expect(record.stopped).toBe(false);
          expect(service.ownsCwd("/checkout")).toBe(true);
        }),
      );
      const record = [...f.records.values()][0]!;
      record.failStop = false;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          expect(record.stopped).toBe(true);
          expect(record.releases).toBe(1);
          expect(service.ownsCwd("/checkout")).toBe(false);
          expect(service.hasOpenWork(threadId)).toBe(false);
        }),
      );
    }),
  ),
);

it.effect("enrolls a monitor before release and rebuilds ownership before recovery", () =>
  provide(
    Effect.gen(function* () {
      const { run, nextAttempt, setStartGate, fs, base } = yield* fixture;
      const gate = yield* Deferred.make<void>();
      setStartGate(gate);
      yield* run((service) =>
        Effect.gen(function* () {
          const ownership = yield* ExecutionResources.ExecutionResources;
          const starting = yield* service.start(input).pipe(Effect.forkChild);
          yield* nextAttempt("start");
          expect(yield* ownership.query({ directory: "/checkout", pinsOnly: true })).toMatchObject([
            { state: "admitted", owner: { threadId }, cleanupPin: true },
          ]);
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(starting);
          yield* nextAttempt("read");
        }),
      );
      // Older receipts have no generation; Stop must still find and kill them.
      const journalPath = `${base}/userdata/monitors.json`;
      yield* fs.writeFileString(
        journalPath,
        (yield* fs.readFileString(journalPath)).replace(/,"generation":\d+/g, ""),
      );
      yield* run(() =>
        Effect.gen(function* () {
          const ownership = yield* ExecutionResources.ExecutionResources;
          expect(yield* ownership.query({ threadId })).toMatchObject([
            { state: "recovering", cleanupPin: true },
          ]);
          yield* ownership.stopOwned({ threadId, commandId: CommandId.make("stop-recovered") });
          expect(yield* ownership.query({ directory: "/checkout", pinsOnly: true })).toEqual([]);
        }),
      );
    }),
  ),
);

it.effect(
  "refuses cleanup and new admission, but not Stop, when restart ownership cannot be read",
  () =>
    provide(
      Effect.gen(function* () {
        const { run, records, nextAttempt, failReads } = yield* fixture;
        yield* run((service) => service.start(input).pipe(Effect.andThen(nextAttempt("read"))));
        failReads(true);
        // A read that fails is tried again for a second.
        yield* run((service) =>
          Effect.gen(function* () {
            const ownership = yield* ExecutionResources.ExecutionResources;
            expect(
              (yield* Effect.result(ownership.query({ directory: "/checkout", pinsOnly: true })))
                ._tag,
            ).toBe("Failure");
            expect((yield* Effect.result(service.start(input)))._tag).toBe("Failure");
            // Stop still sees the monitors this process knows about.
            expect((yield* Effect.result(ownership.query({ threadId })))._tag).toBe("Success");
            expect(records.size).toBe(1);
          }),
        ).pipe(TestClock.withLive);
        failReads(false);
        yield* run(() =>
          Effect.gen(function* () {
            const ownership = yield* ExecutionResources.ExecutionResources;
            yield* ownership.stopOwned({
              threadId,
              commandId: CommandId.make("stop-after-storage-recovery"),
            });
            expect([...records.values()][0]!.stopped).toBe(true);
            expect(yield* ownership.query({ directory: "/checkout", pinsOnly: true })).toEqual([]);
          }),
        );
      }),
    ),
);

it.effect("reports a failed owned shutdown and retains its pin until retry succeeds", () =>
  provide(
    Effect.gen(function* () {
      const { run, records, nextAttempt } = yield* fixture;
      yield* run((service) =>
        Effect.gen(function* () {
          const ownership = yield* ExecutionResources.ExecutionResources;
          yield* service.start(input);
          yield* nextAttempt("read");
          const record = [...records.values()][0]!;
          record.failStop = true;
          const request = { threadId, commandId: CommandId.make("failed-owned-stop") };
          expect((yield* Effect.result(ownership.stopOwned(request)))._tag).toBe("Failure");
          expect(yield* ownership.query({ directory: "/checkout", pinsOnly: true })).toMatchObject([
            { state: "stopping", cleanupPin: true },
          ]);
          record.failStop = false;
          yield* ownership.stopOwned(request);
          expect(yield* ownership.query({ directory: "/checkout", pinsOnly: true })).toEqual([]);
        }),
      );
    }),
  ),
);

it.effect(
  "publishes recovering after follower I/O retries are exhausted and resumes the same job",
  () =>
    provide(
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.run((service) =>
          Effect.gen(function* () {
            const started = yield* service.start(input);
            yield* f.nextAttempt("read");
            const record = [...f.records.values()][0]!;
            const recovering = yield* service.stream(threadId).pipe(
              Stream.filter((entries) => entries.some((entry) => entry.state === "recovering")),
              Stream.runHead,
              Effect.forkChild,
            );
            yield* Deferred.fail(record.read, new MonitorError({ reason: "read" }));
            for (let i = 0; i < 2; i++) {
              yield* TestClock.adjust("1 second");
              yield* f.nextAttempt("read");
            }
            expect(Option.getOrThrow(yield* Fiber.join(recovering))).toMatchObject([
              { monitorId: started.monitorId, state: "recovering" },
            ]);
            record.read = yield* Deferred.make<Read, MonitorError>();
            yield* service.recover(() => Effect.succeed("ok"));
            yield* f.nextAttempt("read");
            expect((yield* service.list(threadId))[0]?.state).toBeUndefined();
            expect(f.records.size).toBe(1);
            yield* service.stop(threadId, started.monitorId);
          }),
        );
      }),
    ),
);

it.effect("retains a recoverable job when its thread access cannot be read", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.run((service) => service.start(input));
      const record = [...f.records.values()][0]!;
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("retry"));
          expect(record.stopped).toBe(false);
          expect(record.releases).toBe(1);
          expect((yield* service.list(threadId))[0]?.state).toBe("recovering");
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read");
          expect(record.releases).toBe(2);
          yield* service.stopThread(threadId);
        }),
      );
    }),
  ),
);

/** Feeds a fake durable job's next read and waits until the follower took it in. */
const makeFeed = (f: Effect.Success<typeof fixture>) => {
  let offset = 0;
  return (output: string, exitCode?: number) =>
    Effect.gen(function* () {
      const record = [...f.records.values()][0]!;
      const waiting = record.read;
      record.read = yield* Deferred.make<Read, MonitorError>();
      offset += output.length;
      yield* Deferred.succeed(waiting, { output, offset, end: exitCode !== undefined, exitCode });
      if (exitCode === undefined) yield* f.nextAttempt("read");
    });
};
const collect = (service: MonitorService.MonitorService["Service"]) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    yield* service.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild,
    );
    return events;
  });
const crash =
  "Traceback (most recent call last):\n" +
  '  File "/pkg/modal/_container_entrypoint.py", line 362, in hydrate_function\n' +
  "ModuleNotFoundError: No module named 'train'\n" +
  "Function fu-4pkLqHwJRQdvrYFnMI4eYy failed during startup.\n";

it.effect("a durable job repeating an error wakes once and keeps that across adoption", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const feed = makeFeed(f);
      yield* f.run((service) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* f.nextAttempt("read");
          const events = yield* collect(service);
          for (const minutes of [1, 1, 2]) {
            yield* feed(crash);
            yield* TestClock.adjust(`${minutes} minutes`);
          }
          // Three crashes arm it; the job still failing minutes later wakes the thread.
          expect(yield* Queue.size(events)).toBe(0);
          yield* feed(crash);
          const stuck = yield* Queue.take(events);
          expect(stuck).toMatchObject({
            urgent: true,
            notification: {
              outcome: "updated",
              summary:
                "Build: still running, same error 4× in 4 min: ModuleNotFoundError: No module named 'train'",
            },
          });
          expect(stuck.text).toBe(
            `Monitor "Build" (${stuck.monitorId}): still running, same error 4× in 4 min: ModuleNotFoundError: No module named 'train'`,
          );
          yield* feed(crash);
          expect(yield* Queue.size(events)).toBe(0);
        }),
      );
      yield* TestClock.adjust("10 minutes");
      yield* f.run((service) =>
        Effect.gen(function* () {
          const events = yield* collect(service);
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read");
          // The adopted follower remembers it already reported this error.
          yield* feed(crash);
          expect(yield* Queue.size(events)).toBe(0);
          for (const minutes of [1, 1, 2]) {
            yield* TestClock.adjust(`${minutes} minutes`);
            yield* feed("Error: connect ECONNREFUSED 127.0.0.1:5432\n");
          }
          expect(yield* Queue.size(events)).toBe(0);
          yield* TestClock.adjust("2 minutes");
          yield* feed("Error: connect ECONNREFUSED 127.0.0.1:5432\n");
          expect((yield* Queue.take(events)).notification.summary).toBe(
            "Build: still running, same error 4× in 5 min: Error: connect ECONNREFUSED 127.0.0.1:5432",
          );
          yield* feed(crash, 1);
          expect((yield* Queue.take(events)).notification.summary).toBe(
            "Build: exited with code 1",
          );
        }),
      );
    }),
  ),
);

it.effect("a durable job past its expected time wakes once, counted from its start", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const feed = makeFeed(f);
      yield* f.run((service) =>
        Effect.gen(function* () {
          const events = yield* collect(service);
          yield* service.start({ ...input, expectMinutes: 5 });
          yield* f.nextAttempt("read");
          yield* feed("epoch 1\n");
          // Overdue at the later of 1.5× and ten minutes past the expected five.
          yield* TestClock.adjust("14 minutes");
          yield* feed("");
          expect(yield* Queue.size(events)).toBe(0);
        }),
      );
      // The deadline passes while the server is down.
      yield* TestClock.adjust("2 minutes");
      yield* f.run((service) =>
        Effect.gen(function* () {
          const events = yield* collect(service);
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read");
          yield* feed("");
          expect(yield* Queue.take(events)).toMatchObject({
            urgent: true,
            notification: {
              outcome: "updated",
              summary: "Build: still running after 16 min (expected 5 min); last output: last line",
            },
          });
          yield* TestClock.adjust("1 hour");
          yield* feed("");
          expect(yield* Queue.size(events)).toBe(0);
        }),
      );
      yield* f.run((service) =>
        Effect.gen(function* () {
          const events = yield* collect(service);
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read");
          yield* feed("");
          yield* feed("done\n", 0);
          // Adopted again: its exit is the only thing left to report.
          expect((yield* Queue.take(events)).notification.summary).toBe(
            "Build: exited with code 0",
          );
        }),
      );
    }),
  ),
);

it.effect("a durable job that exited while the server was down never wakes as overdue", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const feed = makeFeed(f);
      yield* f.run((service) => service.start({ ...input, expectMinutes: 5 }));
      yield* TestClock.adjust("1 hour");
      yield* f.run((service) =>
        Effect.gen(function* () {
          const events = yield* collect(service);
          yield* service.recover(() => Effect.succeed("ok"));
          yield* f.nextAttempt("read");
          yield* feed("done\n", 0);
          expect((yield* Queue.take(events)).notification.summary).toBe(
            "Build: exited with code 0",
          );
          yield* TestClock.adjust("1 hour");
          expect(yield* Queue.size(events)).toBe(0);
        }),
      );
    }),
  ),
);

it.effect("a corrected clock neither ends a durable job nor calls it overdue", () =>
  provide(
    Effect.gen(function* () {
      const f = yield* fixture;
      const feed = makeFeed(f);
      const clock = yield* Clock.Clock;
      let ahead = 0;
      const now = () => clock.currentTimeMillisUnsafe() + ahead;
      yield* f
        .run((service) =>
          Effect.gen(function* () {
            const events = yield* collect(service);
            yield* service.start({ ...input, expectMinutes: 60, timeoutMs: 2 * 3_600_000 });
            yield* f.nextAttempt("read");
            yield* TestClock.adjust("1 minute");
            ahead = 5 * 3_600_000;
            yield* TestClock.adjust("80 minutes");
            yield* feed("");
            const [record] = [...f.records.values()];
            expect(record?.stopped).toBe(false);
            expect(yield* Queue.size(events)).toBe(0);
            // It really ran this long now, whatever the clock says.
            yield* TestClock.adjust("9 minutes");
            yield* feed("");
            expect((yield* Queue.take(events)).notification.summary).toContain(
              "still running after 1.5 h",
            );
            yield* TestClock.adjust("29 minutes");
            yield* feed("");
            expect(record?.stopped).toBe(false);
            // Not past the deadline: the journal's own time limits would end before its real writes.
            yield* TestClock.adjust("1 minute");
            // One last look whether it had ended by itself.
            yield* f.nextAttempt("read");
            const lastLook = record!.read;
            record!.read = yield* Deferred.make<Read, MonitorError>();
            yield* Deferred.succeed(lastLook, {
              output: "",
              offset: 0,
              end: false,
              exitCode: undefined,
            });
            expect((yield* Queue.take(events)).notification.summary).toBe("Build: timed out");
          }),
        )
        .pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillisUnsafe: now,
            currentTimeMillis: Effect.sync(now),
          }),
        );
    }),
  ),
);
