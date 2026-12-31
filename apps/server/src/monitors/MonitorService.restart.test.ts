import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it as one } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as MonitorDelivery from "./MonitorDelivery.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  createScriptedThread,
  makeScriptedAdapter,
} from "../orchestration-v2/testkit/LeadTrace.testkit.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useWatchedSignals } from "@t3tools/shared/testing/watchedSignals";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { makeNeedsYouTracker, NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import { linuxGroupStartTime } from "../process/processGroup.ts";
import * as MonitorService from "./MonitorService.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

const threadId = ThreadId.make("thread:monitor-restart-test");

/** One server lifetime: the layer's scope closing is the server shutting down. */
const serverRun =
  (baseDir: string, storage?: FileSystem.FileSystem) =>
  <A, E>(body: (service: MonitorService.MonitorService["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      return yield* body(yield* MonitorService.MonitorService);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        MonitorService.layer.pipe(
          Layer.provide(storage ? Layer.succeed(FileSystem.FileSystem, storage) : Layer.empty),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

const journalFile = (baseDir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(baseDir, "userdata", "monitors.json");
  });

const readJournal = (baseDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* journalFile(baseDir);
    if (!(yield* fs.exists(file))) return [];
    return (
      JSON.parse(yield* fs.readFileString(file)) as {
        monitors: Array<{
          monitorId: string;
          delivered: string[];
          pendingMatches?: Array<{ sequence: number; detail: string }>;
        }>;
      }
    ).monitors;
  });

const recordJournalWrites = (
  fs: FileSystem.FileSystem,
  writes: string[],
): FileSystem.FileSystem => ({
  ...fs,
  writeFileString: (...args) =>
    Effect.suspend(() => {
      if (args[0].endsWith("monitors.json.partial")) writes.push(args[1]);
      return fs.writeFileString(...args);
    }),
});

const start = (
  service: MonitorService.MonitorService["Service"],
  input: Partial<Parameters<MonitorService.MonitorService["Service"]["start"]>[0]> & {
    readonly command: string;
  },
) =>
  service.start({
    threadId,
    cwd: process.cwd(),
    requestNamespace: "test",
    description: "Restart test",
    ...input,
  });

const watchSignals = useWatchedSignals();

describe("monitors across a server restart", () => {
  it.live("ends the watchers a killed server left before it starts them again", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-monitor-killed-" });
      const pids = (name: string) =>
        fs.readFileString(`${baseDir}/${name}`).pipe(
          Effect.map((text) => text.split("\n").filter(Boolean).map(Number)),
          Effect.orElseSucceed((): Array<number> => []),
        );
      const started = (name: string, count: number) =>
        pids(name).pipe(
          Effect.repeat({
            until: (found) => found.length === count,
            schedule: Schedule.spaced("20 millis"),
          }),
        );
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const watch = (name: string) =>
        `trap "" TERM; echo $$ >> ${baseDir}/${name}; while :; do sleep 0.05; done`;
      // A killed server closes nothing: its watchers go on, without anybody who reads them.
      const killed = yield* serverRun(baseDir)((service) =>
        Effect.all([
          start(service, { command: watch("plain") }),
          start(service, { command: watch("again"), restartable: true }),
        ]).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkScoped);
      const [plain] = yield* started("plain", 1);
      const [again] = yield* started("again", 1);
      // A watcher can print before its server has saved it, and the next server only knows saved ones.
      yield* readJournal(baseDir).pipe(
        Effect.orElseSucceed(() => []),
        Effect.repeat({
          until: (saved) => saved.length === 2,
          schedule: Schedule.spaced("20 millis"),
        }),
      );

      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [, relaunched] = yield* started("again", 2);
          expect({ plain: alive(plain!), again: alive(again!) }).toEqual({
            plain: false,
            again: false,
          });
          expect(alive(relaunched!)).toBe(true);
          expect(yield* pids("plain")).toEqual([plain]);
        }),
      );
      yield* Fiber.interrupt(killed);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The group of process 1 is `kill(-1)`: every process of this user, this server too.
  one.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "starts a watcher again whose saved shell is process 1, and ends nothing for it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-first-" });
        const { monitorId } = yield* serverRun(baseDir)((service) =>
          start(service, { command: "sleep 600", restartable: true }),
        );
        const file = yield* journalFile(baseDir);
        const saved = JSON.parse(yield* fs.readFileString(file)) as {
          monitors: Array<Record<string, unknown>>;
        };
        const startTime = yield* Effect.promise(() => linuxGroupStartTime(1));
        saved.monitors[0]!.shell = { pid: 1, startTime: startTime ?? "" };
        yield* fs.writeFileString(file, JSON.stringify(saved));

        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            const signalled = watchSignals();
            yield* service.recover(() => Effect.succeed("ok"));
            expect(service.hasOpenWork(threadId)).toBe(true);
            expect(signalled.filter((pid) => Math.abs(pid) <= 1)).toEqual([]);
            expect(yield* service.stop(threadId, monitorId)).toBe(true);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("restores a restartable watcher after its working directory comes back", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-mount-" });
      const cwd = path.join(baseDir, "workspace");
      yield* fs.makeDirectory(cwd);
      const { monitorId } = yield* serverRun(baseDir)((service) =>
        start(service, { cwd, command: "sleep 600", restartable: true }),
      );
      yield* fs.remove(cwd, { recursive: true });
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          expect(yield* service.list(threadId)).toMatchObject([{ monitorId, state: "recovering" }]);
          yield* fs.makeDirectory(cwd);
          yield* service.recover(() => Effect.succeed("ok"));
          const restored = yield* service.list(threadId);
          expect(restored).toHaveLength(1);
          expect(restored[0]?.state).toBeUndefined();
          expect(yield* service.stop(threadId, monitorId)).toBe(true);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([undefined, "^line|^after"])(
    "relaunches a restartable monitor without repeating what it reported (wakeOn=%s)",
    (wakeOn) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-restart-" });
        const mark = path.join(baseDir, "ran-once");
        // Prints the same two lines every launch, and one more after the first.
        const command = `printf 'line-a\\nline-b\\nnoise\\n'; printf 'line-stderr\\n' >&2; if [ -f '${mark}' ]; then printf 'after-restart\\nline-a\\n'; fi; touch '${mark}'; sleep 600`;

        const first = yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            const { monitorId } = yield* start(service, {
              command,
              restartable: true,
              ...(wakeOn === undefined ? {} : { wakeOn }),
            });
            const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(event?.notification.detail?.split("\n").sort()).toEqual(
              wakeOn === undefined
                ? ["line-a", "line-b", "noise"]
                : ["line-a", "line-b", "line-stderr"],
            );
            const info = (yield* service.list(threadId))[0];
            expect(info).toMatchObject({
              monitorId,
              restartable: true,
              lastEventAt: expect.any(String),
              lastEventSummary: `${info!.description}: ${event!.notification.detail!.split("\n").at(-1)}`,
            });
            yield* service.acknowledge(event!);
            return { monitorId, sequence: event!.sequence, summary: info!.lastEventSummary };
          }),
        );
        // The shutdown kept it in the private journal.
        expect((yield* readJournal(baseDir)).map((entry) => entry.monitorId)).toEqual([
          first.monitorId,
        ]);
        const file = yield* journalFile(baseDir);
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);

        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            // Until recovery runs, a waiting delegated task still counts it as open.
            expect(service.hasOpenWork(threadId)).toBe(true);
            expect(yield* service.list(threadId)).toMatchObject([
              { monitorId: first.monitorId, state: "recovering", lastEventSummary: first.summary },
            ]);
            yield* service.recover(() => Effect.succeed("ok"));
            const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(event?.monitorId).toBe(first.monitorId);
            expect(event?.notification.detail).toBe("after-restart\nline-a");
            // New ids, so delivery never mistakes it for an event already handled.
            expect(event!.sequence).toBeGreaterThan(first.sequence);
            const [monitor] = yield* service.list(threadId);
            expect(monitor?.monitorId).toBe(first.monitorId);
            expect(monitor?.state).toBeUndefined();
            expect(yield* service.stop(threadId, first.monitorId)).toBe(true);
          }),
        );
        // Stopped and reported: the next restart has nothing to bring back.
        expect(yield* readJournal(baseDir)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("returns the recovered watcher when its caller retries the same request", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-retry-" });
      const request = { command: "sleep 600", restartable: true, clientRequestId: "wait-1" };
      const first = yield* serverRun(baseDir)((service) => start(service, request));
      for (const requestNamespace of ["second-session", "third-session"]) {
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            const retry = { ...request, requestNamespace };
            expect(yield* start(service, retry)).toEqual(first);
            yield* service.recover(() => Effect.succeed("ok"));
            expect(yield* start(service, retry)).toEqual(first);
            const conflict = yield* start(service, { ...retry, command: "sleep 601" }).pipe(
              Effect.flip,
            );
            expect(conflict.reason).toBe("invalid-request");
            expect((yield* service.list(threadId)).map((entry) => entry.monitorId)).toEqual([
              first.monitorId,
            ]);
          }),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("replays a restart failure until delivery acknowledges it", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-restart-" });
      const { monitorId } = yield* serverRun(baseDir)((service) =>
        start(service, { command: "sleep 600", description: "Wait for training" }),
      );

      const tracker = makeNeedsYouTracker();
      const failure = yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service
            .recover(() => Effect.succeed("ok"))
            .pipe(Effect.provideService(NeedsYouTracker, tracker));
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event?.monitorId).toBe(monitorId);
          expect(event?.notification).toMatchObject({
            outcome: "failed",
            summary: "Wait for training: ended: the server restarted before it reported a result",
          });
          // Overview lists it until the person opens the chat.
          expect(
            tracker
              .diedMonitors()
              .map(({ monitorId, description }) => ({ monitorId, description })),
          ).toEqual([{ monitorId, description: "Wait for training" }]);
          expect(event?.notification.detail).toContain("restartable:true");
          expect(yield* service.list(threadId)).toEqual([]);
          return event!;
        }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          expect(service.hasOpenWork(threadId)).toBe(true);
          yield* service.recover(() => Effect.succeed("ok"));
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event).toEqual(failure);
          yield* service.acknowledge(failure);
          expect(service.hasOpenWork(threadId)).toBe(false);
        }),
      );
      expect(yield* readJournal(baseDir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([false, true])(
    "replays the actual exit wake after restarting before delivery (restartable=%s)",
    (restartable) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-exit-restart-" });
        const original = yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            const { monitorId } = yield* start(service, {
              command: "printf 'finished\\n'; exit 3",
              restartable,
            });
            const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(event).toMatchObject({
              monitorId,
              notification: { outcome: "failed", summary: "Restart test: exited with code 3" },
            });
            yield* service.stream(threadId).pipe(
              Stream.filter((monitors) => monitors.length === 0),
              Stream.take(1),
              Stream.runDrain,
            );
            return event!;
          }),
        );

        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            expect(service.hasOpenWork(threadId)).toBe(true);
            expect(yield* service.list(threadId)).toEqual([]);
            yield* service.recover(() => Effect.succeed("ok"));
            const [replayed] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(replayed).toEqual(original);
            yield* service.acknowledge(original);
            expect(service.hasOpenWork(threadId)).toBe(false);
          }),
        );
        expect(yield* readJournal(baseDir)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([{ restartable: false }, { restartable: true }, { durable: true }])(
    "a saved result still reaches a chat that lost full access (%o)",
    (options) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-denied-result-" });
        const original = yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            yield* start(service, { command: "echo finished", ...options });
            const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(event?.notification.summary).toBe("Restart test: exited with code 0");
            return event!;
          }),
        );
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("denied"));
            const [replayed] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(replayed?.notification).toEqual(original.notification);
            yield* service.acknowledge(replayed!);
          }),
        );
        expect(yield* readJournal(baseDir)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops an individual restartable watcher before recovery can relaunch it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-stop-recovery-" });
      const first = yield* serverRun(baseDir)((service) =>
        start(service, { command: "sleep 600", restartable: true }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          expect(yield* service.stop(threadId, first.monitorId)).toBe(true);
          yield* service.recover(() => Effect.succeed("ok"));
          expect(service.hasOpenWork(threadId)).toBe(false);
          expect(yield* service.list(threadId)).toEqual([]);
        }),
      );
      expect(yield* readJournal(baseDir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("removes a recovering restartable monitor when the thread no longer allows it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-restart-denied-" });
      const { monitorId } = yield* serverRun(baseDir)((service) =>
        start(service, { command: "sleep 600", restartable: true }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          expect(yield* service.list(threadId)).toMatchObject([{ monitorId, state: "recovering" }]);
          yield* service.recover(() => Effect.succeed("denied"));
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event?.monitorId).toBe(monitorId);
          expect(event?.notification).toMatchObject({
            outcome: "failed",
            summary: "Restart test: stopped because this chat no longer has full access",
          });
          expect(yield* service.list(threadId)).toEqual([]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("forgets monitors of threads that are gone, and those stopped before recovery", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-restart-" });
      yield* serverRun(baseDir)((service) =>
        start(service, { command: "sleep 600", restartable: true }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("gone"));
          expect(service.hasOpenWork(threadId)).toBe(false);
          expect(yield* service.list(threadId)).toEqual([]);
        }),
      );
      expect(yield* readJournal(baseDir)).toEqual([]);

      yield* serverRun(baseDir)((service) =>
        start(service, { command: "sleep 600", restartable: true }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          // The user pressed Stop before recovery ran: never relaunch it.
          yield* service.stopThread(threadId);
          yield* service.recover(() => Effect.succeed("ok"));
          expect(yield* service.list(threadId)).toEqual([]);
        }),
      );
      expect(yield* readJournal(baseDir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["READY", false] as const)(
    "a repeated unmatched line does not reset the silence notice on restart (wakeOn=%s)",
    (wakeOn) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-silent-reprint-" });
        const marker = (yield* Path.Path).join(baseDir, "relaunch");
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            yield* start(service, {
              command: `printf 'waiting for ready\\n'; if [ -f '${marker}' ]; then sleep 2; else exec tail -f /dev/null; fi`,
              restartable: true,
              wakeOn,
              silenceMs: 1500,
            });
            const [quiet] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(quiet?.notification.summary).toContain("no output");
            yield* service.acknowledge(quiet!);
          }),
        );
        expect((yield* readJournal(baseDir))[0]?.delivered).toHaveLength(1);
        yield* fs.writeFileString(marker, "relaunch");
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            yield* service.recover(() => Effect.succeed("ok"));
            const [next] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
            expect(next?.notification.outcome).toBe("completed");
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a crash before removal cannot restart a stopped watcher or replay its matches", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-stop-crash-" });
      const file = yield* journalFile(baseDir);
      const writes: string[] = [];
      yield* serverRun(
        baseDir,
        recordJournalWrites(fs, writes),
      )((service) =>
        Effect.gen(function* () {
          const { monitorId } = yield* start(service, {
            command: "printf 'ready\\n'; exec tail -f /dev/null",
            restartable: true,
          });
          yield* service.events.pipe(Stream.runHead);
          writes.length = 0;
          yield* service.stop(threadId, monitorId);
        }),
      );
      expect(writes.length).toBeGreaterThanOrEqual(2);
      yield* fs.writeFileString(file, writes[0]!);
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          expect(yield* service.list(threadId)).toEqual([]);
          expect(service.hasOpenWork(threadId)).toBe(false);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a quiet monitor from waking twice across a restart", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-silence-" });
      const marker = path.join(baseDir, "started");
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* start(service, {
            command: `if [ -f '${marker}' ]; then sleep 0.2; else touch '${marker}'; sleep 600; fi`,
            restartable: true,
            silenceMs: 100,
          });
          const [quiet] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(quiet?.notification.summary).toContain("no output");
          yield* service.acknowledge(quiet!);
        }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [next] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(next?.notification.outcome).toBe("completed");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a relaunched watcher that repeats the same line is not called quiet", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-heartbeat-" });
      const marker = path.join(baseDir, "started");
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          const heartbeats =
            "i=0; while [ $i -lt 30 ]; do echo waiting; sleep 0.1; i=$((i+1)); done";
          yield* start(service, {
            command: `if [ -f '${marker}' ]; then ${heartbeats}; else touch '${marker}'; for i in $(seq 100); do echo waiting; done; sleep 600; fi`,
            restartable: true,
            silenceMs: 1_500,
          });
          const [output] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(output?.notification.summary).toContain("output");
          yield* service.acknowledge(output!);
        }),
      );
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [next] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(next?.notification.summary).toBe("Restart test: exited with code 0");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("wakes once when the command goes quiet, and again only after new output", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.gen(function* () {
        const service = yield* MonitorService.MonitorService;
        yield* service.start({
          threadId,
          cwd: process.cwd(),
          requestNamespace: "test",
          command: "echo started; sleep 600",
          description: "Training",
          silenceMs: 1_500,
        });
        const events = yield* service.events.pipe(Stream.take(2), Stream.runCollect);
        expect(events.map((event) => event.notification.summary)).toEqual([
          "Training: output",
          "Training: no output for 2 s",
        ]);
        expect(events[1]?.notification.outcome).toBe("updated");
        // Still quiet: no second silence wake.
        const more = yield* service.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.timeoutOption("2500 millis"),
        );
        expect(more._tag).toBe("None");
      }).pipe(
        Effect.scoped,
        Effect.provide(MonitorService.layer.pipe(Layer.provide(NodeServices.layer))),
      );
    }),
  );

  it.live.each([{ durable: true, wakeOn: "after" }, {}, { silenceMs: 2_000 }])(
    "tells of output and silence at once although the clock was set back: %j",
    (options) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const clock = yield* Clock.Clock;
        let setBack = 0;
        const now = () => clock.currentTimeMillisUnsafe() - setBack;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-set-back-" });
        const go = `${baseDir}/go`;
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            const next = service.events.pipe(Stream.take(1), Stream.runCollect);
            const { monitorId } = yield* start(service, {
              command: `echo before after; until test -e '${go}'; do sleep 0.1; done; ${"silenceMs" in options ? "" : "echo right after; "}sleep 600`,
              persistent: true,
              ...options,
            });
            yield* next;
            setBack = 3 * 60 * 60 * 1_000;
            yield* fs.writeFileString(go, "").pipe(Effect.orDie);
            const [event] = yield* next.pipe(Effect.timeout("20 seconds"));
            expect(event?.text).toContain(
              "silenceMs" in options ? "no output for 2 s" : "right after",
            );
            yield* service.stop(threadId, monitorId);
          }),
        ).pipe(
          Effect.provideService(
            Clock.Clock,
            Object.assign(Object.create(clock) as Clock.Clock, {
              currentTimeMillisUnsafe: now,
              currentTimeMillis: Effect.sync(now),
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("does not count the hours a laptop slept as the command being quiet", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const clock = yield* Clock.Clock;
      let slept = 0;
      const now = () => clock.currentTimeMillisUnsafe() + slept;
      // Waits end as soon as the laptop is awake again, like timers of a real one.
      const laptop = Object.assign(Object.create(clock) as Clock.Clock, {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        sleep: (duration: Duration.Duration) =>
          Effect.suspend(() => {
            const until = now() + Duration.toMillis(duration);
            const wait: Effect.Effect<void> = Effect.suspend(() =>
              now() >= until
                ? Effect.void
                : clock
                    .sleep(Duration.millis(Math.min(20, until - now())))
                    .pipe(Effect.andThen(wait)),
            );
            return wait;
          }),
      });
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "monitor-asleep-",
      });
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* start(service, {
            command: "echo started; sleep 600",
            restartable: true,
            persistent: true,
            silenceMs: 3_000,
          });
          yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          slept = 8 * 60 * 60 * 1_000;
          const opened = clock.currentTimeMillisUnsafe();
          const [quiet] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(quiet?.notification.summary).toBe("Restart test: no output for 3 s");
          expect(clock.currentTimeMillisUnsafe() - opened).toBeGreaterThan(1_000);
        }),
      ).pipe(Effect.provideService(Clock.Clock, laptop));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

it.live(
  "restart replays a matched milestone still awaiting delivery with its original identity",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-unacked-" });
      const marker = (yield* Path.Path).join(baseDir, "relaunch");
      const command = `if [ -f '${marker}' ]; then printf 'milestone\\nnext\\n'; else printf 'milestone\\n'; fi; exec tail -f /dev/null`;
      const original = yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* start(service, { command, restartable: true, wakeOn: "milestone|next" });
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event?.notification.detail).toBe("milestone");
          // Server exits during MonitorDelivery's idle hold, before dispatch and acknowledgement.
          return event!;
        }),
      );
      yield* fs.writeFileString(marker, "relaunch");
      const pending = yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const events = yield* service.events.pipe(Stream.take(2), Stream.runCollect);
          expect(events.map((e) => e.notification.detail)).toEqual(["milestone", "next"]);
          expect(events[0]).toMatchObject(original);
          expect(events[1]!.sequence).toBeGreaterThan(original.sequence);
          return events;
        }),
      );
      const last = pending[1]!;
      const combined = yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          expect(event?.sequence).toBe(last.sequence);
          expect(event?.notification.detail).toBe("milestone\nnext");
          return event!;
        }),
      );
      // Crash once more before acknowledgement. Exercise the actual mailbox
      // against a temporary SQLite database with provider execution disabled.
      const instanceId = ProviderInstanceId.make("codex");
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider should start"),
      } as ProviderAdapter.ProviderAdapterV2["Service"];
      const writes: string[] = [];
      yield* serverRun(
        baseDir,
        recordJournalWrites(fs, writes),
      )((service) =>
        Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("monitor:restart"),
            threadId,
            projectId: ProjectId.make("monitor:restart"),
            title: "Monitor recovery",
            modelSelection: { instanceId, model: "gpt-5.1-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const accepted = yield* Deferred.make<void>();
          const delivery = MonitorDelivery.layer.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(Orchestrator.OrchestratorV2, engine),
                Layer.succeed(MonitorService.MonitorService, {
                  ...service,
                  acknowledge: (event) =>
                    Effect.gen(function* () {
                      writes.length = 0;
                      yield* service.acknowledge(event);
                      yield* Deferred.succeed(accepted, undefined);
                    }),
                }),
              ),
            ),
          );
          yield* Deferred.await(accepted).pipe(Effect.provide(delivery));
          expect(writes).toHaveLength(1);
          const messages = (yield* engine.getThreadProjection(threadId)).messages;
          expect(messages.map((m) => m.id)).toEqual([
            `message:monitor:${combined.generation}:${combined.monitorId}:${combined.sequence}`,
          ]);
          expect(messages.map((m) => m.notification?.detail)).toEqual([
            combined.notification.detail,
          ]);
          expect(
            (yield* readJournal(baseDir).pipe(Effect.provide(NodeServices.layer)))[0],
          ).toMatchObject({ pendingMatches: [] });
          yield* service.stop(threadId, original.monitorId);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "monitor-restart" },
              ProviderAdapterRegistry.layerFromAdapters([adapter]),
              { runEffectWorker: false },
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "keeps the newest pending output within 8000 bytes and counts earlier batches across restarts",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-large-match-" });
      const marker = (yield* Path.Path).join(baseDir, "data");
      const command = `cat '${marker}'; exec tail -f /dev/null`;
      // Each launch contributes a new match while no server acknowledges any.
      const lines = [
        "first" + "a".repeat(3900),
        "next" + "b".repeat(3900),
        "new" + "界".repeat(1600),
        "🟣".repeat(3500) + "end",
      ];
      for (const [index, line] of lines.entries()) {
        yield* fs.writeFileString(marker, line + "\n");
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            if (index === 0) yield* start(service, { command, restartable: true });
            else yield* service.recover(() => Effect.succeed("ok"));
            yield* service.events.pipe(
              Stream.filter((event) => event.notification.detail === line),
              Stream.runHead,
            );
          }),
        );
        const matches = (yield* readJournal(baseDir))[0]?.pendingMatches;
        expect(Buffer.byteLength(JSON.stringify(matches))).toBeLessThanOrEqual(8000);
      }
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [replay] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
          const detail = replay!.notification.detail!;
          expect(detail).toContain("[3 omitted]");
          expect(detail).toMatch(/🟣end$/u);
          expect(detail).not.toContain("�");
          expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(8000);
          yield* service.acknowledge(replay!);
        }),
      );
      expect((yield* readJournal(baseDir))[0]?.pendingMatches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an unacknowledged match survives a relaunch that exits and another restart", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-unacked-exit-" });
    const marker = (yield* Path.Path).join(baseDir, "done");
    const command = `if [ -f '${marker}' ]; then exit 0; fi; printf 'milestone\\n'; exec tail -f /dev/null`;
    const first = yield* serverRun(baseDir)((service) =>
      Effect.gen(function* () {
        yield* start(service, { command, restartable: true, wakeOn: "milestone" });
        const [event] = yield* service.events.pipe(Stream.take(1), Stream.runCollect);
        return event!;
      }),
    );
    yield* fs.writeFileString(marker, "done");
    for (const ack of [false, true]) {
      yield* serverRun(baseDir)((service) =>
        Effect.gen(function* () {
          yield* service.recover(() => Effect.succeed("ok"));
          const [progress, exit] = yield* service.events.pipe(Stream.take(2), Stream.runCollect);
          expect(progress).toMatchObject(first);
          expect(exit?.notification.outcome).toBe("completed");
          expect(exit?.sequence).toBe(first.sequence + 1);
          if (ack) {
            yield* service.acknowledge(progress!);
            yield* service.acknowledge(exit!);
          }
        }),
      );
    }
    expect(yield* readJournal(baseDir)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each([false, true])(
  "delivers bundled output once across a crash (exit accepted = %s)",
  (accepted) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "monitor-exit-accepted-" });
      const gate = (yield* Path.Path).join(baseDir, "finish");
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* createScriptedThread(threadId, "Monitor exit", baseDir);
      for (const restarted of [false, true]) {
        yield* serverRun(baseDir)((service) =>
          Effect.gen(function* () {
            // Let the watcher exit as soon as its first batch reaches the delivery stream.
            const events = restarted
              ? service.events
              : service.events.pipe(
                  Stream.tap((event) =>
                    event.notification.outcome === "updated"
                      ? fs.writeFileString(gate, "done\n").pipe(Effect.orDie)
                      : Effect.void,
                  ),
                );
            const done = yield* Deferred.make<void>();
            const delivery = MonitorDelivery.layer.pipe(
              Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, engine)),
              Layer.provide(
                Layer.succeed(MonitorService.MonitorService, {
                  ...service,
                  events,
                  acknowledge: (event) =>
                    Effect.gen(function* () {
                      // Crash between the chat commit and the journal acknowledgement.
                      if (restarted) yield* service.acknowledge(event);
                      if (event.notification.outcome === "completed")
                        yield* Deferred.succeed(done, undefined);
                    }),
                }),
              ),
            );
            if (!restarted)
              yield* start(service, {
                command: `mkfifo '${gate}' && echo milestone && read -r line < '${gate}'`,
                restartable: true,
              });
            if (!restarted && !accepted) return yield* events.pipe(Stream.take(2), Stream.runDrain);
            yield* Deferred.await(done).pipe(Effect.provide(delivery));
          }),
        );
        const { messages } = yield* engine.getThreadProjection(threadId);
        if (!restarted && !accepted) {
          expect(messages).toEqual([]);
          continue;
        }
        expect(messages.flatMap((message) => message.notification?.detail ?? [])).toEqual([
          "milestone",
        ]);
        expect(
          messages.filter((message) => message.notification?.outcome === "completed"),
        ).toHaveLength(1);
      }
      expect(yield* readJournal(baseDir)).toEqual([]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "monitor-exit-accepted" },
          ProviderAdapterRegistry.layerFromAdapters([
            makeScriptedAdapter({
              leadThreadId: threadId,
              onInput: () => {},
              script: () => Effect.die("No turn should run"),
            }),
          ]),
          { runEffectWorker: false },
        ),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
);
