import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  registerBotRoutineGate,
  resetBotsRuntimeForTests,
  setBotThreads,
} from "../bots/botsRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as Tasks from "./ScheduledTaskService.ts";
import * as State from "./ScheduledTaskState.ts";

const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "scheduled-durability-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const input = Schema.decodeUnknownSync(ScheduledTaskUpsertInput)({
  id: "task:durability",
  title: "Review",
  prompt: "Review {{body.number}} {{body.missing}}",
  enabled: true,
  schedule: { type: "webhook" },
  projectId: "project:test",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});
const serviceLayer = (
  launch: Launch,
  threads: Partial<Threads.ThreadManagementService["Service"]> = {},
) =>
  Tasks.layer.pipe(
    Layer.provideMerge(State.layer),
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(Scheduler.Scheduler)({
          register: (_name, work) => work.pipe(Effect.forkScoped, Effect.asVoid),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({ launch }),
        Layer.mock(Threads.ThreadManagementService)({
          getProjectThreadRecords: () => Effect.succeed({} as never),
          ...threads,
        }),
        Layer.mock(Secrets.SecretRequests)({}),
        Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      ),
    ),
  );
type Launch = ThreadLaunch.ThreadLaunchService["Service"]["launch"];
const statePath = Effect.gen(function* () {
  return (yield* Path.Path).join(
    (yield* ServerConfig.ServerConfig).stateDir,
    "scheduled-task-state.json",
  );
});
const trigger = (
  task: { id: string; webhook?: { path: string } | undefined },
  relayDeliveryId: string,
) => ({
  hookId: task.id,
  token: task.webhook!.path.split("/").at(-1)!,
  relayDeliveryId,
  method: "POST",
  path: "/api/hooks/task",
  query: "",
  headers: { "content-type": "application/json" },
  bodyText: '{"number":7}',
  body: new TextEncoder().encode('{"number":7}'),
});

it.effect.each([
  "deleted chat",
  "missing projection",
  "archived chat",
  "rejected message",
  "transient error",
] as const)("records a webhook failure for a %s", (scenario) =>
  Effect.gen(function* () {
    const nextDispatch = yield* Deferred.make<void>();
    let attempts = 0;
    const missingProjection = (threadId: ThreadId) =>
      new Orchestrator.OrchestratorProjectionError({
        threadId,
        cause: new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
      });
    const layer = serviceLayer(() => Effect.die("unexpected new chat"), {
      getThreadRecords: (threadId) =>
        scenario === "missing projection"
          ? Effect.fail(missingProjection(threadId))
          : Effect.succeed({ runs: [] } as never),
      sendToThread: ({ projectId, threadId, commandId }) =>
        Effect.gen(function* () {
          if (++attempts === 2) {
            yield* Deferred.succeed(nextDispatch, undefined);
            return yield* Effect.never;
          }
          if (scenario === "archived chat")
            return yield* new Threads.ThreadManagementThreadArchivedError({ threadId });
          if (scenario === "rejected message")
            return yield* new Orchestrator.OrchestratorCommandRejectedError({
              commandId,
              commandType: "message.dispatch",
            });
          return yield* scenario === "deleted chat"
            ? new Threads.ThreadManagementThreadNotFoundError({ projectId, threadId })
            : new Threads.ThreadManagementProjectionLoadError({
                projectId,
                threadId,
                cause: scenario === "missing projection" ? missingProjection(threadId) : "busy",
              });
        }),
    });
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({ ...input, threadId: ThreadId.make("deleted") });
      const first = yield* service.triggerWebhook(trigger(task, "first"));
      assert(first._tag === "accepted");
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) =>
          tasks.some((t) => t.id === task.id && t.lastRunStatus === "failed"),
        ),
        Stream.runHead,
      );
      yield* service.triggerWebhook(trigger(task, "second"));
      // The per-task permit has passed to the next delivery, so the first worker finished.
      yield* Deferred.await(nextDispatch);
      const pending = (yield* (yield* State.ScheduledTaskState).read).deliveries;
      assert.equal(
        pending.some((entry) => entry.relayDeliveryId === "first"),
        scenario === "transient error",
      );
      if (scenario !== "transient error") {
        const reason =
          scenario === "archived chat"
            ? "Its chat is archived."
            : scenario === "rejected message"
              ? "Its chat did not accept the message."
              : "Its chat was deleted.";
        const { runs } = yield* service.listRuns({ id: task.id });
        const run = runs.find((run) => run.id.endsWith("first"));
        assert.equal(run?.error, reason);
        if (scenario === "missing projection") assert.isNull(run?.threadId);
        const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
        assert.equal(
          deliveries.find((delivery) => delivery.id === first.deliveryId)?.error,
          reason,
        );
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("Run now returns the right edit mark if the task became a webhook before pausing", () =>
  Effect.gen(function* () {
    const sending = yield* Deferred.make<void>();
    const deleted = yield* Deferred.make<void>();
    const layer = serviceLayer(() => Effect.die("unexpected new chat"), {
      sendToThread: ({ projectId, threadId }) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(sending, undefined);
          yield* Deferred.await(deleted);
          return yield* new Threads.ThreadManagementThreadNotFoundError({ projectId, threadId });
        }),
    });
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const bound = { ...input, threadId: ThreadId.make("deleted") };
      const { task } = yield* service.upsert({
        ...bound,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      const running = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(sending);
      yield* service.upsert({
        ...bound,
        schedule: {
          type: "webhook",
          signature: { header: "x-signature", encoding: "hex", prefix: "", secret: "example" },
        },
      });
      yield* Deferred.succeed(deleted, undefined);
      const paused = (yield* Fiber.join(running)).task;
      assert.isFalse(paused.enabled);
      assert.equal(paused.editMark, (yield* service.list()).tasks[0]?.editMark);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("a webhook that cannot be sent is tried less and less often, for a day at most", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-24T12:00:00.000Z"));
    const attempts: number[] = [];
    let works = false;
    /** Tries that are not over yet. The span ends after the next try was planned. */
    const trying = new Set<Tracer.Span>();
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (options.name !== "ScheduledTaskService.runWebhookDelivery") return span;
        trying.add(span);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          trying.delete(span);
        };
        return span;
      },
    });
    /** What the scheduler does every five seconds. `pass` asks for it: a day has 17,280 of them. */
    let lookForDueWork: Effect.Effect<void> = Effect.void;
    const layerScheduler = Layer.succeed(Scheduler.Scheduler, {
      register: Effect.fnUntraced(function* <E, R>(_: string, run: Effect.Effect<void, E, R>) {
        lookForDueWork = run.pipe(Effect.provideContext(yield* Effect.context<R>()), Effect.orDie);
      }),
    });
    const layerRetries = Tasks.layer.pipe(
      Layer.provideMerge(State.layer),
      Layer.provideMerge(layerScheduler),
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (request) =>
              Effect.gen(function* () {
                attempts.push(yield* Clock.currentTimeMillis);
                if (works) return {} as never;
                return yield* new ThreadLaunch.ThreadLaunchError({
                  operation: "provision-worktree",
                  commandId: request.commandId,
                  projectId: request.projectId,
                  cause: "disk is away",
                });
              }),
          }),
          Layer.mock(Threads.ThreadManagementService)({}),
          Layer.mock(Secrets.SecretRequests)({}),
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const state = yield* State.ScheduledTaskState;
      const { task } = yield* service.upsert(input);
      /** Lets this much time pass, giving each try's file writes the real time they need. */
      const pass = (minutes: number, stepSeconds: number) =>
        Effect.gen(function* () {
          for (let left = minutes * 60; left > 0; left -= stepSeconds) {
            yield* TestClock.adjust(`${stepSeconds} seconds`);
            yield* lookForDueWork;
            while (trying.size > 0)
              yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
          }
        });
      /** The delivery is off the books. Without the fix this never ends. */
      const settled = Effect.gen(function* () {
        // The clock can move on while a try still writes: the next one is then due a little later.
        for (let more = 0; more < 15 && (yield* state.read).deliveries.length > 0; more++)
          yield* pass(1, 60);
        while ((yield* state.read).deliveries.length > 0)
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      });
      yield* service.triggerWebhook(trigger(task, "first"));
      // Each step costs real file reads, so only the first tries get small ones.
      yield* pass(5, 5);
      yield* pass(55, 30);
      // 5 s, 10 s, 20 s … then ten minutes apart. It was every five seconds: 720 tries.
      assert.isAtLeast(attempts.length, 10);
      assert.isAtMost(attempts.length, 14);
      assert.equal(
        (yield* service.listWebhookDeliveries({ id: task.id })).deliveries[0]?.error,
        "Could not prepare its worktree. Trying again.",
      );
      works = true;
      yield* pass(11, 60);
      yield* settled;
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "succeeded");

      works = false;
      yield* service.triggerWebhook(trigger(task, "second"));
      yield* pass(24 * 60 + 10, 10 * 60);
      yield* pass(1, 60);
      yield* settled;
      const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
      assert.deepInclude(deliveries[0], {
        outcome: "dispatch_failed",
        error: "Gave up: it could not be sent in time.",
      });
      const tried = attempts.length;
      yield* pass(60, 10 * 60);
      assert.lengthOf(attempts, tried);
    }).pipe(Effect.provide(layerRetries), Effect.withTracer(tracer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("a webhook held by a paused bot is not sent again as well", () =>
  Effect.gen(function* () {
    const sends: string[] = [];
    let holds = 0;
    const heldTwice = yield* Deferred.make<void>();
    registerBotRoutineGate(() =>
      Effect.suspend(() =>
        ++holds === 2 ? Deferred.succeed(heldTwice, undefined) : Effect.void,
      ).pipe(Effect.as(true)),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => registerBotRoutineGate(null)));
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({ ...input, threadId: ThreadId.make("bot") });
      yield* service.triggerWebhook(trigger(task, "first"));
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks[0]?.lastRunStatus === "failed"),
        Stream.runHead,
      );
      // The next delivery takes its turn only once the first one is through.
      yield* service.triggerWebhook(trigger(task, "second"));
      yield* Deferred.await(heldTwice);
      const { deliveries } = yield* (yield* State.ScheduledTaskState).read;
      assert.isFalse(deliveries.some((entry) => entry.relayDeliveryId === "first"));
      assert.lengthOf(sends, 0);
    }).pipe(
      Effect.provide(
        serviceLayer(() => Effect.die("unexpected new chat"), {
          sendToThread: ({ text }) =>
            Effect.sync(() => sends.push(text)).pipe(Effect.as({} as never)),
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect(
  "recovers accepted and waiting deliveries from disk and replays committed dispatch identities",
  () =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
      const hold = yield* Deferred.make<void>();
      const committed = new Set<string>();
      const effects: string[] = [];
      const launch: Launch = (request) =>
        Effect.gen(function* () {
          if (!committed.has(request.commandId)) {
            committed.add(request.commandId);
            effects.push(request.initialMessage!.text);
          }
          yield* Queue.offer(launches, request);
          yield* Deferred.await(hold);
          return {
            threadId: ThreadId.make(`thread:${request.commandId}`),
            resumed: false,
          } as never;
        });
      let webhookRequest: ReturnType<typeof trigger>;
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const { task } = yield* service.upsert(input);
        webhookRequest = trigger(task, "first");
        assert.equal((yield* service.triggerWebhook(webhookRequest))._tag, "accepted");
        yield* Queue.take(launches); // The command committed, but the caller never saw its result.
        assert.equal((yield* service.triggerWebhook(trigger(task, "second")))._tag, "accepted");
        assert.lengthOf((yield* (yield* State.ScheduledTaskState).read).deliveries, 2);
      }).pipe(Effect.provide(serviceLayer(launch)));

      const fs = yield* FileSystem.FileSystem;
      const file = yield* statePath;
      assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
      const saved = yield* fs.readFileString(file);
      assert.include(saved, '"prompt":"Review 7 "');
      assert.notInclude(saved, '"token"');

      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const recovered = yield* Queue.take(launches);
        assert.include(recovered.commandId, "delivery:relay:first");
        const duplicate = yield* service.triggerWebhook(webhookRequest!);
        assert.equal(duplicate._tag === "accepted" ? duplicate.outcome : "", "duplicate");
        assert.equal(yield* Queue.size(launches), 0);
        yield* Deferred.succeed(hold, undefined);
        const next = yield* Queue.take(launches);
        assert.include(next.commandId, "delivery:relay:second");
        assert.deepEqual(effects, ["Review 7 ", "Review 7 "]);
        // This persisted transition marks the second dispatch, with no sleeps or polling.
        yield* service.subscribeList().pipe(
          Stream.filter(
            ({ tasks }) => tasks[0]!.runCount >= 2 && tasks[0]!.lastRunStatus === "succeeded",
          ),
          Stream.runHead,
        );
      }).pipe(Effect.provide(serviceLayer(launch)));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("records dispatch separately from agent completion, paginates, and reloads history", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:history");
    let deletedAt: DateTime.Utc | null = null;
    const runs: Array<{
      id: RunId;
      threadId: ThreadId;
      userMessageId: MessageId;
      status: "queued" | "failed" | "completed" | "cancelled";
      retainQueuedMessage?: true;
      completedAt: DateTime.Utc | null;
      providerRetryContinuationOfRunId?: RunId;
    }> = [];
    const layer = serviceLayer(
      (request) =>
        Effect.sync(() => {
          runs.push({
            id: RunId.make(`run:${request.commandId}`),
            threadId,
            userMessageId: request.initialMessage!.messageId!,
            status: "queued",
            completedAt: null,
          });
          return {
            threadId,
            projection: { thread: { id: threadId }, runs: [...runs] },
            resumed: false,
          } as never;
        }),
      { getThreadRecords: () => Effect.succeed({ thread: { deletedAt }, runs } as never) },
    );
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60000 },
      });
      yield* service.runNow({ id: task.id });
      yield* service.runNow({ id: task.id });
      const first = yield* service.listRuns({ id: task.id, limit: 1 });
      assert.lengthOf(first.runs, 1);
      assert.equal(first.runs[0]!.dispatchStatus, "dispatched");
      assert.equal(first.runs[0]!.runStatus, "queued");
      assert.equal(first.runs[0]!.threadId, threadId);
      assert.isNotNull(first.nextCursor);
      const second = yield* service.listRuns({ id: task.id, before: first.nextCursor!, limit: 1 });
      assert.notEqual(first.runs[0]!.messageId, second.runs[0]!.messageId);
      assert.isNull(second.nextCursor);
      runs[0]!.status = "cancelled";
      const older = () => service.listRuns({ id: task.id, before: first.nextCursor!, limit: 1 });
      assert.isUndefined((yield* older()).runs[0]!.retainQueuedMessage);
      runs[0]!.retainQueuedMessage = true;
      assert.isTrue((yield* older()).runs[0]!.retainQueuedMessage);
      runs[1]!.status = "failed";
      runs[1]!.completedAt = now;
      const updated = (yield* service.listRuns({ id: task.id })).runs[0]!;
      assert.equal(updated.dispatchStatus, "dispatched");
      assert.equal(updated.runStatus, "failed");
      assert.equal(updated.finishedAt, DateTime.formatIso(now));
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const history = yield* service.listRuns({ id: input.id! });
      assert.lengthOf(history.runs, 2);
      assert.equal(history.runs[0]!.runStatus, "failed");
      // SSHCode tried the failed turn again by itself, and that worked.
      const later = DateTime.add(now, { minutes: 1 });
      runs.push({
        id: RunId.make("run:retry"),
        threadId,
        userMessageId: MessageId.make("message:retry"),
        status: "completed",
        completedAt: later,
        providerRetryContinuationOfRunId: runs[1]!.id,
      });
      const retried = (yield* service.listRuns({ id: input.id! })).runs[0]!;
      assert.equal(retried.runId, runs[1]!.id);
      assert.equal(retried.runStatus, "completed");
      assert.equal(retried.finishedAt, DateTime.formatIso(later));

      // It ran out of usage instead, or was signed out, and went on by itself afterwards.
      for (const resumed of [
        `limit-resume:${threadId}:${runs[1]!.id}:automatic-reset:1`,
        `signin-resume:${threadId}:${runs[1]!.id}`,
      ]) {
        runs.pop();
        assert.equal((yield* service.listRuns({ id: input.id! })).runs[0]!.runStatus, "failed");
        runs.push({
          id: RunId.make("run:resumed"),
          threadId,
          userMessageId: MessageId.make(resumed),
          status: "completed",
          completedAt: later,
        });
        const finished = (yield* service.listRuns({ id: input.id! })).runs[0]!;
        assert.equal(finished.runStatus, "completed");
        assert.equal(finished.finishedAt, DateTime.formatIso(later));
      }
      // Deleting the chat leaves the outcome and stored identity intact.
      deletedAt = later;
      const afterDelete = (yield* service.listRuns({ id: input.id! })).runs[0]!;
      assert.isNull(afterDelete.threadId);
      assert.equal(afterDelete.runStatus, "completed");
      assert.equal((yield* (yield* State.ScheduledTaskState).read).runs[0]!.threadId, threadId);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect(
  "previews the shared renderer with redaction, missing paths, and bounded output without dispatch or persistence",
  () =>
    Effect.gen(function* () {
      let dispatched = false;
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const { task } = yield* service.upsert(input);
        const fs = yield* FileSystem.FileSystem;
        const file = yield* statePath;
        const before = yield* fs.exists(file);
        const preview = yield* service.previewWebhook({
          id: task.id,
          template: "{{headers}} {{query}} {{body.number}} {{body.nope}} {{headers.X-Event}}",
          method: "POST",
          path: "/sample",
          query: "token=secret&event=opened",
          headers: { Authorization: "private", "X-Event": "opened" },
          bodyText: '{"number":7}',
        });
        assert.notInclude(preview.prompt, "private");
        assert.notInclude(preview.prompt, "secret");
        assert.include(preview.prompt, "[redacted]");
        assert.include(preview.prompt, "7  opened");
        assert.deepEqual(preview.missing, ["body.nope"]);
        assert.equal(preview.characterCount, preview.prompt.length);
        assert.isFalse(preview.tooLong);
        const large = yield* service.previewWebhook({
          id: task.id,
          template: "{{body}}".repeat(100),
          method: "POST",
          path: "/sample",
          query: "",
          headers: {},
          bodyText: "x".repeat(65536),
        });
        assert.equal(large.characterCount, 6553600);
        assert.equal(large.prompt.length, 65536);
        assert.isTrue(large.tooLong);
        assert.isTrue(large.truncated);
        assert.isFalse(dispatched);
        assert.equal(yield* fs.exists(file), before);
        assert.lengthOf((yield* service.listWebhookDeliveries({ id: task.id })).deliveries, 0);
        assert.equal((yield* service.list()).tasks[0]!.runCount, 0);
      }).pipe(
        Effect.provide(
          serviceLayer(() =>
            Effect.sync(() => {
              dispatched = true;
              return {} as never;
            }),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("preserves unreadable or malformed state instead of overwriting accepted work", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* statePath;
    const kept = Effect.gen(function* () {
      const folder = path.dirname(file);
      const names = (yield* fs.readDirectory(folder)).filter((name) =>
        name.startsWith("scheduled-task-state.json.unreadable-"),
      );
      return yield* Effect.forEach(names, (name) => fs.readFileString(path.join(folder, name)));
    });
    yield* fs.writeFileString(file, "broken", { mode: 0o600 });
    yield* Effect.gen(function* () {
      const state = yield* State.ScheduledTaskState;
      yield* state.update((current) => ({ ...current, runs: [...current.runs] }));
    }).pipe(Effect.provide(State.layer));
    assert.deepEqual(yield* kept, ["broken"]);
    // Something that cannot even be read is left where it is.
    yield* fs.remove(file);
    yield* fs.makeDirectory(file);
    const failure = yield* Effect.gen(function* () {
      yield* State.ScheduledTaskState;
    }).pipe(Effect.provide(State.layer), Effect.flip);
    assert.equal(
      failure.message,
      "The saved schedules could not be read. Check that SSHCode may read its own folder.",
    );
    assert.isTrue(yield* fs.exists(file));
  }).pipe(Effect.provide(layerFiles)),
);

it.effect(
  "does not claim or dispatch a relay delivery when its durable acceptance cannot be saved",
  () =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const fs = yield* FileSystem.FileSystem;
        const file = yield* statePath;
        const { task } = yield* service.upsert(input);
        // A directory at the destination makes the atomic rename fail reliably on every platform.
        yield* fs.makeDirectory(file);
        const request = trigger(task, "storage-failure");
        const failure = yield* service.triggerWebhook(request).pipe(Effect.flip);
        assert.equal(
          failure.message,
          "The schedules could not be saved. Check that the disk is not full, then try again.",
        );
        assert.equal(yield* Queue.size(launches), 0);
        yield* fs.remove(file, { recursive: true });
        const accepted = yield* service.triggerWebhook(request);
        assert.equal(accepted._tag === "accepted" ? accepted.outcome : "", "accepted");
        yield* Queue.take(launches);
      }).pipe(
        Effect.provide(
          serviceLayer((request) => Queue.offer(launches, request).pipe(Effect.as({} as never))),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("says in one sentence why a run ended before its result was saved", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* statePath;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60000 },
      });
      yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      const { tasks } = yield* service.list();
      assert.equal(tasks[0]?.lastRunStatus, "failed");
      assert.equal(
        tasks[0]?.lastRunError,
        "The schedules could not be saved. Check that the disk is not full, then try again.",
      );
    }).pipe(
      Effect.provide(
        serviceLayer(() =>
          // The disk refuses the state file while the message is on its way.
          fs
            .remove(file, { force: true })
            .pipe(
              Effect.andThen(fs.makeDirectory(file)),
              Effect.orDie,
              Effect.andThen(Effect.die("no answer")),
            ),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

/** Two schedules, one cut by a crash, and a webhook whose private key file is gone. */
const withLostWebhookKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.gen(function* () {
    const service = yield* Tasks.ScheduledTaskService;
    yield* service.upsert(input);
    yield* service.upsert({
      ...input,
      id: ScheduledTaskId.make("task:cut"),
      schedule: { type: "interval", everyMs: 60_000 },
    });
  }).pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
  yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running' WHERE task_id = 'task:cut'`;
  yield* sql`UPDATE scheduled_tasks SET webhook_token = ${`hook:v1:${"0".repeat(64)}`}
             WHERE task_id = ${input.id!}`;
});

it.effect("frees a schedule cut by a crash beside a webhook whose key is gone", () =>
  Effect.gen(function* () {
    yield* withLostWebhookKey;
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.void.pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
    const [row] = yield* sql<{ last_run_status: string }>`
      SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'task:cut'`;
    assert.equal(row?.last_run_status, "failed");
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("lists every schedule beside a webhook whose key is gone, which says so itself", () =>
  Effect.gen(function* () {
    yield* withLostWebhookKey;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { tasks } = yield* service.list();
      assert.deepEqual(tasks.map((task) => task.id).toSorted(), ["task:cut", input.id]);
      const webhook = tasks.find((task) => task.id === input.id);
      const reason =
        "Could not open this computer’s webhook credentials. Check its private storage.";
      assert.equal(webhook?.lastRunStatus, "failed");
      assert.equal(webhook?.lastRunError, reason);
      assert.isUndefined(webhook?.webhook);
      const failure = yield* service.upsert({ ...input, title: "New" }).pipe(Effect.flip);
      assert.equal(failure.message, reason);
      assert.isString(webhook?.editMark);
      yield* service.delete({ id: input.id!, expectedEditMark: webhook?.editMark });
      yield* service.delete({ id: input.id! });
      assert.lengthOf((yield* service.list()).tasks, 1);
    }).pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("runs once for one press of Run now that arrives twice", () =>
  Effect.gen(function* () {
    const launches: string[] = [];
    let answers = false;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60000 },
      });
      const press = (id: string) => service.runNow({ id: task.id, commandId: CommandId.make(id) });
      // One that failed is tried again under its own id, which the chat it started knows.
      assert.equal((yield* press("first")).task.lastRunStatus, "failed");
      answers = true;
      const { task: ran } = yield* press("first");
      assert.equal(ran.lastRunStatus, "succeeded");
      assert.equal((yield* press("first")).task.runCount, ran.runCount);
      yield* press("second");
      assert.lengthOf(launches, 3);
      assert.equal(launches[0], launches[1]);
      assert.notEqual(launches[1], launches[2]);
      assert.lengthOf((yield* service.listRuns({ id: task.id })).runs, 2);
    }).pipe(
      Effect.provide(
        serviceLayer((request) =>
          Effect.suspend(() => {
            launches.push(request.commandId);
            return answers
              ? Effect.succeed({} as never)
              : Effect.fail(
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "dispatch-message",
                    commandId: request.commandId,
                    projectId: input.projectId,
                    cause: "fixture failure",
                  }),
                );
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("Run now says that the schedule is already starting a run, or gone", () =>
  Effect.gen(function* () {
    const launched = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      const first = yield* Effect.forkChild(service.runNow({ id: task.id }));
      yield* Deferred.await(launched);
      const second = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(second.message, "This schedule is already running.");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* service.delete({ id: task.id });
      const gone = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(gone.message, "This schedule is gone. It may have been deleted.");
    }).pipe(
      Effect.provide(
        serviceLayer(() =>
          Deferred.succeed(launched, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({} as never),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("reads the run history although the disk takes nothing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* statePath;
    const messages: string[] = [];
    let status = "running";
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60_000 },
        threadId: ThreadId.make("chat"),
      });
      yield* service.runNow({ id: task.id });
      status = "completed";
      yield* fs.remove(file);
      yield* fs.makeDirectory(file);
      const { runs } = yield* service.listRuns({ id: task.id });
      assert.deepEqual(
        runs.map((run) => [run.dispatchStatus, run.runStatus]),
        [["dispatched", "completed"]],
      );
    }).pipe(
      Effect.provide(
        serviceLayer(() => Effect.die("unexpected new chat"), {
          sendToThread: ({ messageId }) =>
            Effect.sync(() => {
              messages.push(messageId);
              return {} as never;
            }),
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  runs: messages.map((id) => ({
                    id: RunId.make("run"),
                    ordinal: 1,
                    userMessageId: id,
                    status,
                    completedAt: null,
                  })),
                  messages: [],
                }) as never,
            ),
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("starts on a full disk after a crash in the middle of a run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* statePath;
    yield* Effect.gen(function* () {
      const { update } = yield* State.ScheduledTaskState;
      yield* update((state) => ({
        ...state,
        runs: [
          {
            id: CommandId.make("scheduled-task:cut"),
            taskId: ScheduledTaskId.make("task:cut"),
            projectId: input.projectId,
            scheduledAt: "2026-12-25T09:00:00.000Z",
            trigger: "scheduled",
            dispatchStatus: "dispatching",
            dispatchedAt: null,
            error: null,
            threadId: null,
            messageId: MessageId.make("scheduled-task-message:cut"),
            runId: null,
            runStatus: null,
            finishedAt: null,
          },
        ],
      }));
    }).pipe(Effect.provide(State.layer));
    const folder = (yield* Path.Path).dirname(file);
    yield* fs.chmod(folder, 0o555);
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(
      Effect.provide(serviceLayer(() => Effect.die("unexpected run"))),
      Effect.ensuring(fs.chmod(folder, 0o755).pipe(Effect.orDie)),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("a schedule cut by a crash goes on although the server started on a full disk", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      yield* service.upsert({ ...input, schedule: { type: "interval", everyMs: 60_000 } });
    }).pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
    yield* sql`
      UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = updated_at
    `;
    yield* sql`
      CREATE TRIGGER full_disk BEFORE UPDATE ON scheduled_tasks
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
    `;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const freed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks[0]!),
        Stream.filter((row) => row.lastRunStatus !== "running"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("12 seconds");
      yield* sql`DROP TRIGGER full_disk`;
      yield* TestClock.adjust("5 seconds");
      const row = Option.getOrThrow(yield* Fiber.join(freed));
      assert.equal(row.lastRunStatus, "failed");
      assert.equal(row.lastRunError, "Run was interrupted by a server restart.");
      assert.isNotNull(row.nextRunAt);
    }).pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("a schedule whose result a full disk refused goes on once there is room", () =>
  Effect.gen(function* () {
    let sent = 0;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      yield* sql`
        CREATE TRIGGER full_disk BEFORE UPDATE ON scheduled_tasks
        WHEN OLD.last_run_status = 'running'
        BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
      `;
      yield* Effect.flip(service.runNow({ id: task.id }));
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "running");
      const freed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks[0]!),
        Stream.filter((row) => row.lastRunStatus !== "running"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("12 seconds");
      yield* sql`DROP TRIGGER full_disk`;
      yield* TestClock.adjust("5 seconds");
      const row = Option.getOrThrow(yield* Fiber.join(freed));
      assert.equal(row.lastRunStatus, "failed");
      assert.equal(row.runCount, 1);
      assert.isNotNull(row.nextRunAt);

      const next = yield* service.runNow({ id: task.id });
      assert.equal(next.task.lastRunStatus, "succeeded");
      assert.equal(sent, 2);
    }).pipe(
      Effect.provide(
        serviceLayer(() =>
          Effect.sync(() => {
            sent += 1;
            return {} as never;
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("a run a full disk leaves open is not taken for one the last stop cut", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const schedule = { type: "interval", everyMs: 60_000 } as const;
    const [cut, task] = yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const first = yield* service.upsert({ ...input, schedule });
      const second = yield* service.upsert({
        ...input,
        id: "task:second" as typeof input.id,
        schedule,
      });
      return [first.task, second.task] as const;
    }).pipe(Effect.provide(serviceLayer(() => Effect.die("unexpected run"))));
    yield* sql`
      UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = updated_at
      WHERE task_id = ${cut.id}
    `;
    yield* sql`
      CREATE TRIGGER full_disk BEFORE UPDATE ON scheduled_tasks
      WHEN OLD.last_run_status = 'running'
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
    `;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      // Its message goes out, and only the result cannot be written.
      yield* Effect.flip(service.runNow({ id: task.id }));
      yield* sql`DROP TRIGGER full_disk`;
      // The recovery from the last stop tries again before this run's own release does.
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("5 seconds");
      const { tasks } = yield* service.list();
      const ran = tasks.find(({ id }) => id === task.id);
      assert.equal(ran?.lastRunStatus, "failed");
      assert.notEqual(ran?.lastRunError, "Run was interrupted by a server restart.");
      assert.equal(ran?.runCount, 1);
      assert.equal(
        tasks.find(({ id }) => id === cut.id)?.lastRunError,
        "Run was interrupted by a server restart.",
      );
    }).pipe(Effect.provide(serviceLayer(() => Effect.succeed({} as never))));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("keeps failed dispatches as history without reporting an agent success", () =>
  Effect.gen(function* () {
    let attempts = 0;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60000 },
      });
      const first = yield* service.runNow({ id: task.id });
      assert.equal(first.task.lastRunStatus, "failed");
      const original = (yield* service.listRuns({ id: task.id })).runs[0]!;
      assert.equal(original.dispatchStatus, "failed");
      assert.equal(original.error, "Could not open its project.");
      assert.equal(original.error, first.task.lastRunError);
      assert.isNull(original.runStatus);
      assert.isNull(original.runId);
      assert.isNull(original.dispatchedAt);

      const next = yield* service.runNow({ id: task.id });
      assert.equal(next.task.lastRunError, "Could not start its chat.");
      const history = yield* service.listRuns({ id: task.id });
      assert.equal(history.runs.find((run) => run.id === original.id)?.error, original.error);
    }).pipe(
      Effect.provide(
        serviceLayer((request) =>
          Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: ++attempts === 1 ? "resolve-project" : "dispatch-message",
              commandId: request.commandId,
              projectId: input.projectId,
              cause: "fixture failure",
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect(
  "bounds the occurrence ledger and keeps distinct manual runs at the same clock time",
  () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const { task } = yield* service.upsert({
          ...input,
          schedule: { type: "interval", everyMs: 60000 },
        });
        for (let i = 0; i < 52; i++) yield* service.runNow({ id: task.id });
        const history = yield* service.listRuns({ id: task.id, limit: 50 });
        assert.lengthOf(history.runs, 50);
        assert.equal(new Set(history.runs.map((run) => run.id)).size, 50);
        assert.isNull(history.nextCursor);
        const state = yield* State.ScheduledTaskState;
        assert.lengthOf((yield* state.read).runs, 50);
      }).pipe(Effect.provide(serviceLayer(() => Effect.succeed({} as never))));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("history follows the actual run when a one-shot steers a busy chat", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("busy-chat");
    const run = {
      id: RunId.make("already-running"),
      userMessageId: MessageId.make("original-prompt"),
      status: "running",
      completedAt: null as DateTime.Utc | null,
    };
    const messages: { id: MessageId; runId: RunId }[] = [];
    const layer = serviceLayer(() => Effect.die("unexpected launch"), {
      sendToThread: ({ messageId, mode }) =>
        Effect.sync(() => {
          assert.equal(mode, "auto");
          const message = { id: messageId, runId: run.id };
          messages.push(message);
          return {
            projection: { thread: { id: threadId }, runs: [run], messages },
            delivery: "steered",
            message,
            run,
          } as never;
        }),
      getThreadRecords: () => Effect.succeed({ runs: [run], messages } as never),
    });
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        threadId,
        schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z" },
      });
      yield* service.runNow({ id: task.id });
      assert.lengthOf(messages, 1);
      run.status = "failed";
      run.completedAt = yield* DateTime.now;
      const history = (yield* service.listRuns({ id: task.id })).runs[0]!;
      assert.equal(history.dispatchStatus, "dispatched");
      assert.equal(history.runId, run.id);
      assert.equal(history.runStatus, "failed");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect.each(["sent", "held"] as const)(
  "Send again finishes an early one-time message %s before its result could be saved",
  (delivery) =>
    Effect.gen(function* () {
      let deliveries = 0;
      let paused = delivery === "held";
      setBotThreads({ active: true, threads: new Map() });
      registerBotRoutineGate(() =>
        Effect.sync(() => {
          if (paused) deliveries++;
          return paused;
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(resetBotsRuntimeForTests));
      const layer = serviceLayer(() => Effect.die("unexpected launch"), {
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
        sendToThread: () =>
          Effect.sync(() => {
            deliveries++;
            return {} as never;
          }),
      });
      const sql = yield* SqlClient.SqlClient;
      const id = input.id!;
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        yield* service.upsert({
          ...input,
          threadId: ThreadId.make("bot"),
          schedule: { type: "once", runAt: "2027-01-01T10:00:00.000Z" },
        });
        yield* sql`
          CREATE TRIGGER full_disk BEFORE UPDATE ON scheduled_tasks
          WHEN OLD.last_run_status = 'running'
          BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
        `;
        yield* Effect.flip(service.runNow({ id, commandId: CommandId.make("send-now") }));
        assert.equal(deliveries, 1);
      }).pipe(Effect.provide(layer));
      yield* sql`DROP TRIGGER full_disk`;
      paused = !paused;
      yield* TestClock.adjust("10 minutes");
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "failed");
        const before = yield* service.listRuns({ id });
        const retry = { id, commandId: CommandId.make("send-again") };
        for (let i = 0; i < 2; i++) {
          assert.include((yield* service.runNow(retry)).task, {
            lastRunStatus: "succeeded",
            lastRunError: null,
            lastRunAt: before.runs[0]!.dispatchedAt,
            nextRunAt: null,
            runCount: 1,
          });
        }
        assert.equal(deliveries, 1);
        assert.deepEqual(yield* service.listRuns({ id }), before);
        assert.equal(
          (yield* service.list()).tasks[0]?.lastRunHeldByBot,
          delivery === "held" ? true : undefined,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect.each(["interval", "once"] as const)(
  "a retried %s routine already held by a bot stays delivered after resume",
  (type) =>
    Effect.gen(function* () {
      let paused = true;
      let sent = 0;
      let held = 0;
      setBotThreads({ active: true, threads: new Map() });
      registerBotRoutineGate(() =>
        Effect.sync(() => {
          if (paused) held++;
          return paused;
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(resetBotsRuntimeForTests));
      const layer = serviceLayer(() => Effect.die("unexpected launch"), {
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
        sendToThread: () =>
          Effect.sync(() => {
            sent++;
            return {} as never;
          }),
      });
      const press = { id: input.id!, commandId: CommandId.make("press") };
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        yield* service.upsert({
          ...input,
          threadId: ThreadId.make("bot"),
          schedule:
            type === "once"
              ? { type, runAt: "2027-01-01T10:00:00.000Z" }
              : { type, everyMs: 3600000 },
        });
        yield* service.runNow(press);
        assert.equal(held, 1);
        assert.include((yield* service.list()).tasks[0], {
          lastRunStatus: "succeeded",
          lastRunError: null,
          lastRunHeldByBot: true,
        });
        assert.include((yield* service.listRuns({ id: press.id })).runs[0], {
          dispatchStatus: "dispatched",
          error: null,
          heldByBot: true,
        });
      }).pipe(Effect.provide(layer));
      paused = false;
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const { task } = yield* service.runNow(press);
        assert.equal(sent, 0);
        assert.equal(task.runCount, 1);
        assert.isTrue(task.lastRunHeldByBot);
        if (type === "interval") {
          yield* service.runNow({ ...press, commandId: CommandId.make("another") });
          assert.equal(sent, 1);
          const reply = yield* service.runNow(press);
          assert.equal(reply.task.runCount, 2);
          assert.isUndefined(reply.task.lastRunHeldByBot);
          assert.equal(sent, 1);
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect(
  "history points to the scheduled run with an open card and clears it after the answer",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("reports");
      const runs: {
        id: RunId;
        userMessageId: MessageId;
        status: string;
        completedAt: DateTime.Utc;
      }[] = [];
      const requests = [
        { nodeId: "ask", kind: "user_input", status: "pending" },
        { nodeId: "confirm", kind: "command", status: "pending" },
      ];
      const layer = serviceLayer(() => Effect.die("unexpected launch"), {
        sendToThread: ({ messageId }) =>
          Effect.gen(function* () {
            const run = {
              id: RunId.make("report-" + runs.length),
              userMessageId: messageId,
              status: "completed",
              completedAt: yield* DateTime.now,
            };
            runs.push(run);
            return { threadId, run } as never;
          }),
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId },
                runs,
                nodes: [
                  { id: "ask", runId: runs[0]?.id },
                  { id: "confirm", runId: runs[1]?.id },
                ],
                runtimeRequests: requests,
              }) as never,
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* Tasks.ScheduledTaskService;
        const { task } = yield* service.upsert({
          ...input,
          threadId,
          schedule: { type: "interval", everyMs: 3600000 },
        });
        for (let day = 0; day < 3; day++) yield* service.runNow({ id: task.id });
        assert.include((yield* service.list()).tasks[0], { lastRunId: runs[2]!.id });
        const open = () =>
          service
            .listRuns({ id: task.id })
            .pipe(Effect.map(({ runs }) => runs.map((r) => r.needs)));
        assert.deepEqual(yield* open(), [undefined, "approval", "input"]);
        requests[0]!.status = "resolved";
        assert.deepEqual(yield* open(), [undefined, "approval", undefined]);
        requests[1]!.status = "cancelled";
        assert.deepEqual(yield* open(), [undefined, undefined, undefined]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);

it.effect("Send again finishes a one-time message that a restart cut after sending", () =>
  Effect.gen(function* () {
    const attempts: Array<{ commandId: CommandId; messageId: MessageId }> = [];
    const layer = serviceLayer(() => Effect.die("unexpected launch"), {
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      sendToThread: ({ commandId, messageId }) =>
        Effect.sync(() => {
          attempts.push({ commandId, messageId });
          return {} as never;
        }),
    });
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      yield* service.upsert({
        ...input,
        threadId: ThreadId.make("chat"),
        schedule: { type: "once", runAt: "2027-01-01T10:00:00.000Z" },
      });
      const [saved] = yield* sql<{ schedule_json: string; next_run_at: string }>`
          SELECT schedule_json, next_run_at FROM scheduled_tasks
        `;
      yield* service.runNow({ id: input.id!, commandId: CommandId.make("early") });
      // The server stops after the history says "sent" and before the schedule's own row does.
      yield* sql`
          UPDATE scheduled_tasks SET last_run_status = 'running', run_count = 0,
            next_run_at = ${saved!.next_run_at}, schedule_json = ${saved!.schedule_json}
        `;
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const service = yield* Tasks.ScheduledTaskService;
      assert.include((yield* service.list()).tasks[0], { lastRunStatus: "failed" });
      yield* service.runNow({ id: input.id!, commandId: CommandId.make("again") });
      assert.include((yield* service.list()).tasks[0], {
        lastRunStatus: "succeeded",
        nextRunAt: null,
        runCount: 1,
      });
      // The history already says it was sent: only the schedule's own row was left to finish.
      yield* service.runNow({ id: input.id!, commandId: CommandId.make("another") });
      assert.equal(attempts.length, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(Sqlite.layerMemory, layerFiles))),
);
