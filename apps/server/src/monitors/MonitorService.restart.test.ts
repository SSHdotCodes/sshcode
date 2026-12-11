import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { makeNeedsYouTracker, NeedsYouTracker } from "../overview/NeedsYouTracker.ts";
import * as MonitorService from "./MonitorService.ts";

const threadId = ThreadId.make("thread:monitor-restart-test");

/** One server lifetime: the layer's scope closing is the server shutting down. */
const serverRun =
  (baseDir: string) =>
  <A, E>(body: (service: MonitorService.MonitorService["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      return yield* body(yield* MonitorService.MonitorService);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        MonitorService.layer.pipe(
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
      JSON.parse(yield* fs.readFileString(file)) as { monitors: Array<{ monitorId: string }> }
    ).monitors;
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

describe("monitors across a server restart", () => {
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
          expect(event?.notification.outcome).toBe("failed");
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
          "Training: no output for 0 min",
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
});
