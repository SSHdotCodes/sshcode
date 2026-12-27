import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  RunId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { quietStateFromQuestion } from "./QuietRuns.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect.each(["pause", "deletion"] as const)("a pending edit cannot undo a %s", (action) =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        title: "Paint",
        prompt: "List colors.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-paint",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "fixture", model: "example" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task } = yield* service.upsert(input);
      const pending = yield* decodeUpsertInput({
        ...input,
        id: task.id,
        title: "Painting",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        requireExisting: true,
        expectedEditMark: task.editMark,
      });
      // Change the task while the save checks the project, after its first read.
      const saving = yield* service.upsert(pending).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(checking);
      if (action === "deletion") {
        yield* service.delete({ id: task.id });
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(saving)).toMatchObject({
          _tag: "Failure",
          failure: { message: "This schedule is gone. It may have been deleted." },
        });
        expect((yield* service.list()).tasks).toEqual([]);
        return;
      }
      yield* service.setEnabled({ id: task.id, enabled: false });
      yield* Deferred.succeed(resume, undefined);
      expect((yield* Fiber.join(saving))._tag).toBe("Failure");
      const paused = (yield* service.list()).tasks[0]!;
      expect(paused).toMatchObject({
        title: "Paint",
        enabled: false,
        nextRunAt: null,
      });
      const rebased = yield* decodeUpsertInput({
        ...pending,
        enabled: false,
        expectedEditMark: paused.editMark,
      });
      expect(paused.editMark).not.toBe(task.editMark);
      const saved = yield* service.upsert(rebased);
      yield* TestClock.adjust("1 second");
      expect(yield* service.upsert(rebased)).toEqual(saved);
      expect((yield* service.upsert({ ...rebased, title: "Stale" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect((yield* service.list()).tasks[0]).toMatchObject({ title: "Painting", enabled: false });
      const older = yield* service.upsert({ ...input, id: task.id, title: "Older window" });
      expect(older.task.title).toBe("Older window");
    }).pipe(
      Effect.provide(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Scheduler.layer,
              SqlitePersistence.layerMemory,
              ScheduledTaskStateTest.layer,
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () =>
                  Deferred.succeed(checking, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.as(true),
                  ),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("rejects a stale form save after deletion while preserving explicit-id creates", () =>
  Effect.gen(function* () {
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        id: "scheduled-task:edit-after-delete",
        title: "Review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project-stale-schedule",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const created = yield* service.upsert(input);
      const edit = yield* decodeUpsertInput({ ...input, requireExisting: true, title: "Edited" });
      expect((yield* service.upsert(edit)).task.title).toBe("Edited");
      yield* service.delete({ id: created.task.id });

      const failure = yield* service.upsert(edit).pipe(Effect.flip);
      expect(failure.message).toBe("This schedule is gone. It may have been deleted.");
      const marked = yield* service
        .upsert({
          ...edit,
          expectedEditMark: created.task.editMark,
          schedule: { type: "once", runAt: "1970-01-01T00:00:00.000Z" },
        })
        .pipe(Effect.flip);
      expect(marked.message).toBe(failure.message);
      expect((yield* service.list()).tasks).toEqual([]);

      expect((yield* service.upsert(input)).task.id).toBe(created.task.id);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("preserves a due run when a save only pads the scheduled hour", () =>
  Effect.gen(function* () {
    const dueAt = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) - 1_000);

    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        commandId: "schedule-time-format",
        title: "Morning review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "9:00" },
        projectId: "project-schedule-time-format",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        creationSource: "mcp",
      });
      const created = yield* service.upsert(input);
      const expectedDueAt = DateTime.formatIso(DateTime.toUtc(dueAt));
      expect(created.task.nextRunAt).toBe(expectedDueAt);

      // Cross the due time before the scheduler's first five-second tick.
      yield* TestClock.setTime(DateTime.toEpochMillis(dueAt) + 1_000);
      const update = yield* decodeUpsertInput({
        ...input,
        id: created.task.id,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
      });
      const updated = yield* service.upsert(update);
      expect(updated.task.nextRunAt).toBe(expectedDueAt);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(expectedDueAt);

      const rescheduled = yield* service.upsert({
        ...update,
        schedule: { type: "fixed_time", timeOfDay: "09:30" },
      });
      expect(rescheduled.task.nextRunAt).toBe(
        DateTime.formatIso(DateTime.toUtc(DateTime.add(dueAt, { minutes: 30 }))),
      );
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("a repeating task does not wait for the old time after the clock is set back", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-09T09:00:00.000Z"));
    const poll = yield* Ref.make(Effect.void);
    const sent = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getProjectThreadRecords: () => Effect.succeed({} as never),
            getThreadRecords: () =>
              Effect.succeed({ runs: [], providerThreads: [], messages: [] } as never),
            sendToThread: () => Deferred.succeed(sent, undefined).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              name === "scheduled-tasks"
                ? Effect.context<R>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(poll, work.pipe(Effect.orDie, Effect.provideContext(context))),
                    ),
                  )
                : Effect.void,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const nextRunAt = Effect.map(service.list(), ({ tasks }) => tasks[0]?.nextRunAt);
      yield* decodeUpsertInput({
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project:test",
        threadId: "thread:clock-set-back",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));
      expect(yield* nextRunAt).toBe("2026-07-09T09:01:00.000Z");

      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      yield* yield* Ref.get(poll);
      expect(yield* nextRunAt).toBe("2026-07-01T09:01:00.000Z");
      expect(yield* Deferred.isDone(sent)).toBe(false);
      yield* TestClock.setTime(Date.parse("2026-07-01T09:01:00.000Z"));
      yield* yield* Ref.get(poll);
      yield* Deferred.await(sent);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("a fixed time follows the computer into another time zone", () =>
  Effect.gen(function* () {
    const timeZone = process.env.TZ;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (timeZone === undefined) delete process.env.TZ;
        else process.env.TZ = timeZone;
      }),
    );
    process.env.TZ = "America/New_York";
    yield* TestClock.setTime(Date.parse("2026-07-01T16:00:00.000Z"));
    const poll = yield* Ref.make(Effect.void);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(Scheduler.Scheduler)({
            register: (_name, work) =>
              Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        ),
      ),
    );
    const next = Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* yield* Ref.get(poll);
      return (yield* service.list()).tasks[0]?.nextRunAt;
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        title: "Morning review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        projectId: "project:travel",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task } = yield* service.upsert(input);
      expect(yield* next).toBe("2026-07-02T13:00:00.000Z");
      yield* TestClock.adjust("1 second");
      process.env.TZ = "America/Los_Angeles";
      expect(yield* next).toBe("2026-07-02T16:00:00.000Z");
      const saved = yield* service.upsert({
        ...input,
        id: task.id,
        expectedEditMark: task.editMark,
        title: "Morning check",
      });
      expect(saved.task).toMatchObject({
        title: "Morning check",
        nextRunAt: "2026-07-02T16:00:00.000Z",
      });
    }).pipe(Effect.provide(layer));

    // Travelled while the server was off.
    process.env.TZ = "Europe/London";
    expect(yield* next.pipe(Effect.provide(layer))).toBe("2026-07-02T08:00:00.000Z");
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("a fixed time that passes while Run now still starts its chat is not lost", () =>
  Effect.gen(function* () {
    const at = (hour: number, minute: number) =>
      DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe(
          { year: 2026, month: 7, day: 1, hour, minute, second: 0, millisecond: 0 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      );
    yield* TestClock.setTime(at(8, 59));
    const poll = yield* Ref.make(Effect.void);
    const starting = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const dueSent = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(Scheduler.Scheduler)({
            register: (_name, work) =>
              Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            // A new worktree with a setup script takes minutes.
            launch: ({ commandId }) =>
              (commandId?.includes(":manual:")
                ? Deferred.succeed(starting, undefined).pipe(
                    Effect.andThen(Deferred.await(started)),
                  )
                : Deferred.succeed(dueSent, undefined)
              ).pipe(Effect.as({} as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* decodeUpsertInput({
        title: "Morning review",
        prompt: "Review the open pull requests.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        projectId: "project:run-now",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));
      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      yield* TestClock.setTime(at(9, 1));
      yield* yield* Ref.get(poll);
      yield* Deferred.succeed(started, undefined);
      yield* Fiber.join(manual);
      expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(task.nextRunAt);

      yield* yield* Ref.get(poll);
      yield* Deferred.await(dueSent);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect.each(["deleted", "archived"] as const)("a repeating task whose chat was %s", (fate) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-09T09:00:00.000Z"));
    const poll = yield* Ref.make(Effect.void);
    const tries = yield* Queue.unbounded<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(Scheduler.Scheduler)({
            register: (_name, work) =>
              Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getProjectThreadRecords: () => Effect.succeed({} as never),
            getThreadRecords: () => Effect.succeed({ runs: [] } as never),
            sendToThread: ({ projectId, threadId }) =>
              Effect.gen(function* () {
                yield* Queue.offer(tries, undefined);
                if (fate === "deleted")
                  return yield* new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId,
                    threadId,
                  });
                return yield* new ThreadManagementService.ThreadManagementThreadArchivedError({
                  threadId,
                });
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* decodeUpsertInput({
        title: "Look at the build",
        prompt: "Is the build green?",
        enabled: true,
        schedule: { type: "interval", everyMs: 600_000 },
        projectId: "project:gone",
        threadId: "thread:gone",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));
      const failed = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((entry) => entry.id === task.id)),
        Stream.filter((entry) => entry?.lastRunStatus === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 minutes");
      yield* yield* Ref.get(poll);
      yield* Queue.take(tries);
      expect(yield* Fiber.join(failed)).toMatchObject(
        fate === "deleted"
          ? { enabled: false, nextRunAt: null, lastRunError: "Paused: its chat was deleted." }
          : { enabled: true, lastRunError: "Its chat is archived." },
      );
      // The history says why in the words of that run.
      expect((yield* service.listRuns({ id: task.id })).runs[0]?.error).toBe(
        fate === "deleted" ? "Its chat was deleted." : "Its chat is archived.",
      );
      yield* TestClock.adjust("10 minutes");
      yield* yield* Ref.get(poll);
      if (fate === "archived") yield* Queue.take(tries);
      expect(yield* Queue.size(tries)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("keeps one queued recurring occurrence, while manual and one-time runs still send", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const poll = yield* Ref.make(Effect.void);
    const runs: OrchestrationV2Run[] = [];
    const messages: OrchestrationV2ConversationMessage[] = [];
    const queue = (
      messageId: MessageId,
      taskId: OrchestrationV2ConversationMessage["scheduledTaskId"],
    ) => {
      const run = {
        id: RunId.make(`run:${messageId}`),
        userMessageId: messageId,
        status: "queued",
        completedAt: null,
      } as OrchestrationV2Run;
      runs.push(run);
      messages.push({
        id: messageId,
        scheduledTaskId: taskId,
      } as OrchestrationV2ConversationMessage);
    };
    // A different task in the same chat must not block this one.
    queue(MessageId.make("other-message"), ScheduledTaskId.make("task:other"));
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(Scheduler.Scheduler)({
        register: (_name, work) =>
          Effect.context<Effect.Services<typeof work>>().pipe(
            Effect.flatMap((context) =>
              Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
            ),
          ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getProjectThreadRecords: () => Effect.succeed({} as never),
        sendToThread: (input) =>
          Effect.sync(() => {
            queue(input.messageId, input.scheduledTaskId);
            return {} as never;
          }),
        getThreadRecords: (_threadId, _fields, filter) =>
          Effect.succeed({
            runs,
            messages:
              filter?.messageIds === undefined
                ? messages
                : messages.filter((m) => filter.messageIds!.includes(m.id)),
          } as never),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        id: "task:coalesce",
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project:test",
        threadId: "thread:busy",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const { task } = yield* service.upsert(input);

      const tick = ScheduledTaskStateTest.runTick(Ref.get(poll).pipe(Effect.flatten));
      const count = (id: typeof task.id) =>
        runs.filter(
          (r) =>
            r.status === "queued" &&
            messages.find((m) => m.id === r.userMessageId)?.scheduledTaskId === id,
        ).length;
      for (let n = 0; n < 3; n++) {
        yield* TestClock.adjust("61 seconds");
        yield* tick;
        expect((yield* service.list()).tasks[0]?.nextRunAt).toBe(`2026-07-01T09:0${n + 2}:00.000Z`);
      }
      expect(count(task.id)).toBe(1);
      expect(
        (yield* service.listRuns({ id: task.id })).runs.filter(
          (r) => r.dispatchStatus === "skipped",
        ),
      ).toHaveLength(2);
      yield* service.runNow({ id: task.id });
      expect(count(task.id)).toBe(2);
      for (let i = 0; i < runs.length; i++) runs[i] = { ...runs[i]!, status: "running" };
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(task.id)).toBe(1);
      const { task: once } = yield* service.upsert({
        ...input,
        id: ScheduledTaskId.make("task:once"),
        schedule: { type: "once", runAt: "2026-07-01T09:05:00.000Z" },
      });
      queue(MessageId.make("once-already-queued"), once.id);
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(once.id)).toBe(2);
      yield* TestClock.adjust("7 minutes");
      yield* tick;
      expect(count(task.id)).toBe(1);
      expect((yield* service.list()).tasks.find((t) => t.id === task.id)?.nextRunAt).toBe(
        "2026-07-01T09:13:03.000Z",
      );

      // Stop holds what waits until a person sends it. A busy chat still takes no second one...
      for (let i = 0; i < runs.length; i++)
        if (runs[i]!.status === "queued")
          runs[i] = { ...runs[i]!, queueHeld: true, queueHoldReason: { kind: "manual" } };
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(task.id)).toBe(1);
      // ...and once it is idle the schedule goes on past the held one.
      for (let i = 0; i < runs.length; i++)
        if (runs[i]!.status === "running") runs[i] = { ...runs[i]!, status: "interrupted" };
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(task.id)).toBe(2);

      // Held behind a failed turn's automatic retry it goes out by itself, so it is the only one
      // until no retry is to come: a network retry can wait for hours.
      const retrying = (status: "scheduled" | "exhausted") => {
        for (let i = 0; i < runs.length; i++) {
          if (runs[i]!.status === "queued")
            runs[i] = {
              ...runs[i]!,
              queueHeld: true,
              queueHoldReason: { kind: "failure", sourceRunId: runs[0]!.id },
            };
        }
        runs[0] = {
          ...runs[0]!,
          status: "failed",
          automaticProviderRetry: { attempt: 1, status, scheduledAt: null },
        };
      };
      retrying("scheduled");
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(task.id)).toBe(2);
      retrying("exhausted");
      yield* TestClock.adjust("61 seconds");
      yield* tick;
      expect(count(task.id)).toBe(3);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect(
  "pausing or deleting a schedule takes its waiting message back, not one sent by hand",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const poll = yield* Ref.make(Effect.void);
      const runs = [{ id: "run:busy", userMessageId: "busy", status: "running" }];
      const messages: Array<{ id: string; scheduledTaskId: string | undefined }> = [];
      const queued = () => runs.filter((run) => run.status === "queued").map((run) => run.id);
      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(Scheduler.Scheduler)({
          register: (_name, work) =>
            Effect.context<Effect.Services<typeof work>>().pipe(
              Effect.flatMap((context) =>
                Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
              ),
            ),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getProjectThreadRecords: () => Effect.succeed({} as never),
          sendToThread: ({ messageId, scheduledTaskId }) =>
            Effect.sync(() => {
              runs.push({ id: `run:${messageId}`, userMessageId: messageId, status: "queued" });
              messages.push({ id: messageId, scheduledTaskId });
              return {} as never;
            }),
          getThreadRecords: () => Effect.succeed({ runs, messages } as never),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type !== "queued-run.cancel") return {} as never;
              for (const run of runs) if (run.id === command.runId) run.status = "cancelled";
              return {} as never;
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const tick = ScheduledTaskStateTest.runTick(Ref.get(poll).pipe(Effect.flatten));
        const { task } = yield* decodeUpsertInput({
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project:test",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
        yield* TestClock.adjust("61 seconds");
        yield* tick;
        yield* service.runNow({ id: task.id });
        expect(queued()).toHaveLength(2);
        // The other window answered "Keep running" first. A late Pause must leave both runs.
        const sql = yield* SqlClient.SqlClient;
        const pauseQuestionId = TurnItemId.make("schedule-pause:earlier");
        yield* sql`
          UPDATE scheduled_tasks SET quiet_runs_json = ${quietStateFromQuestion({ id: pauseQuestionId })}
          WHERE task_id = ${task.id}
        `;
        yield* service.setEnabled({ id: task.id, enabled: true, pauseQuestionId });
        const late = yield* service.setEnabled({ id: task.id, enabled: false, pauseQuestionId });
        expect(late.task.enabled).toBe(true);
        expect(queued()).toHaveLength(2);

        yield* service.setEnabled({ id: task.id, enabled: false });
        expect(queued()).toEqual([expect.stringContaining(":manual:")]);

        for (const run of runs) if (run.status === "queued") run.status = "completed";
        yield* service.setEnabled({ id: task.id, enabled: true });
        yield* TestClock.adjust("61 seconds");
        yield* tick;
        expect(queued()).toHaveLength(1);
        yield* service.delete({ id: task.id });
        expect(queued()).toEqual([]);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
    ),
);

it.effect(
  "pausing withdraws remaining queued runs when one cancel fails, and takes back an in-flight scheduled send",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const poll = yield* Ref.make(Effect.void);
      const sendStarted = yield* Deferred.make<void>();
      const releaseSend = yield* Deferred.make<void>();
      const inflightWithdrawn = yield* Deferred.make<void>();
      const runs: Array<{ id: string; userMessageId: string; status: string }> = [
        { id: "run:busy", userMessageId: "busy", status: "running" },
        {
          id: "run:already-started",
          userMessageId: "scheduled-task-message:old:2026-07-01T08:58:00.000Z:scheduled",
          status: "queued",
        },
        {
          id: "run:still-waiting",
          userMessageId: "scheduled-task-message:old:2026-07-01T08:59:00.000Z:scheduled",
          status: "queued",
        },
      ];
      let ownedTaskId = "";
      const messages: Array<{ id: string; scheduledTaskId: string | undefined }> = [];
      const cancelled: Array<string> = [];
      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(Scheduler.Scheduler)({
          register: (_name, work) =>
            Effect.context<Effect.Services<typeof work>>().pipe(
              Effect.flatMap((context) =>
                Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignore)),
              ),
            ),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getProjectThreadRecords: () => Effect.succeed({} as never),
          sendToThread: ({ messageId, scheduledTaskId }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sendStarted, undefined);
              yield* Deferred.await(releaseSend);
              runs.push({ id: `run:${messageId}`, userMessageId: messageId, status: "queued" });
              messages.push({ id: messageId, scheduledTaskId });
              return {} as never;
            }),
          getThreadRecords: () =>
            Effect.succeed({
              runs,
              messages: [
                ...runs
                  .filter((r) => r.id !== "run:busy")
                  .map((r) => ({ id: r.userMessageId, scheduledTaskId: ownedTaskId })),
                ...messages,
              ],
            } as never),
          dispatch: (command) => {
            if (command.type === "queued-run.cancel" && command.runId === "run:already-started") {
              return Effect.fail("run already started" as never);
            }
            if (command.type === "queued-run.cancel") {
              cancelled.push(command.runId);
              for (const run of runs) if (run.id === command.runId) run.status = "cancelled";
              if (command.runId !== "run:still-waiting") {
                return Deferred.succeed(inflightWithdrawn, undefined).pipe(Effect.as({} as never));
              }
            }
            return Effect.succeed({} as never);
          },
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* decodeUpsertInput({
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project:test",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
        ownedTaskId = task.id;

        // First: pause withdraws `run:still-waiting` even though `run:already-started` fails to cancel.
        yield* service.setEnabled({ id: task.id, enabled: false });
        yield* Effect.yieldNow;
        expect(cancelled).toContain("run:still-waiting");

        // Second: re-enable with an empty queue, fire a due tick, and pause while sendToThread is in flight.
        runs.length = 1;
        yield* service.setEnabled({ id: task.id, enabled: true });
        yield* TestClock.adjust("61 seconds");
        yield* yield* Ref.get(poll);
        yield* Deferred.await(sendStarted);
        yield* service.setEnabled({ id: task.id, enabled: false });
        yield* Deferred.succeed(releaseSend, undefined);
        yield* Deferred.await(inflightWithdrawn);
        expect(runs.filter((run) => run.status === "queued")).toEqual([]);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
    ),
);

it.effect("a dispatch that never returns does not stop other due tasks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const healthyStarted = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.andThen(
              input.title === "Hangs" ? Effect.never : Deferred.succeed(healthyStarted, undefined),
            ),
            Effect.as({ threadId: `thread-${input.title}`, resumed: false } as never),
          ),
        isNonGitProject: () => Effect.succeed(false),
        mainBranch: () => Effect.succeed("main"),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const upsert = (title: string) =>
        decodeUpsertInput({
          title,
          prompt: "Review the open pull requests.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-hung-dispatch",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
      yield* upsert("Hangs");
      yield* TestClock.adjust("1 second");
      yield* upsert("Healthy");
      // Both are due within one tick; the first one's launch never returns. Each tick reads and
      // writes real files, and one that comes meanwhile is skipped: time passes until one gets there.
      yield* TestClock.adjust("61 seconds").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("1 millis"))),
        Effect.repeat({ until: () => Deferred.isDone(healthyStarted) }),
      );
      for (let minute = 0; minute < 5; minute++) yield* TestClock.adjust("61 seconds");
      const seen = yield* Ref.get(launched);
      expect(seen.filter((name) => name === "Hangs")).toHaveLength(1);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
    const releaseLookup = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = "thread:paused-during-lookup";
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getProjectThreadRecords: () => Effect.succeed({} as never),
            getThreadRecords: () =>
              Effect.fiber.pipe(
                Effect.flatMap((fiber) => Deferred.succeed(lookupStarted, fiber)),
                Effect.andThen(Deferred.await(releaseLookup)),
                Effect.as({ runs: [], providerThreads: [], messages: [] } as never),
              ),
            sendToThread: () => Ref.update(sends, (n) => n + 1).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              name === "scheduled-tasks"
                ? Effect.context<R>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                    ),
                  )
                : Effect.void,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* decodeUpsertInput({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: "project:test",
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      expect(work).not.toBeNull();
      yield* work!;
      const checking = yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      expect(paused.task.enabled).toBe(false);
      expect(paused.task.lastRunStatus).toBe("never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Fiber.await(checking);
      expect(yield* Ref.get(sends)).toBe(0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      expect(after?.enabled).toBe(false);
      expect(after?.lastRunStatus).toBe("never");
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("a task turned on while its interrupted Run now is recorded keeps its next run", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const duringRelease = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          SqlitePersistence.layerMemory,
          ScheduledTaskStateTest.layer,
          Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.succeed(
            ScheduledTaskService.ScheduledTaskWebhookOrigin,
            Ref.getAndSet(duringRelease, Effect.void).pipe(
              Effect.flatten,
              Effect.as({ relayHookBaseUrl: null }),
            ),
          ),
        ),
      ),
    );

    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* decodeUpsertInput({
        title: "Digest",
        prompt: "Summarize updates.",
        enabled: false,
        schedule: { type: "interval", everyMs: 10 * 60_000 },
        projectId: "project-digest",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));

      const manual = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Ref.set(
        duringRelease,
        service.setEnabled({ id: task.id, enabled: true }).pipe(Effect.orDie),
      );
      yield* Fiber.interrupt(manual);

      const [after] = (yield* service.list()).tasks;
      expect(after).toMatchObject({
        enabled: true,
        lastRunStatus: "failed",
        nextRunAt: "2026-07-01T12:10:00.000Z",
      });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("restores a missing next run on startup for an enabled recurring task", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T12:00:00.000Z"));
    const deps = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const taskId = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const { task } = yield* decodeUpsertInput({
        title: "Recovered",
        prompt: "Check again.",
        enabled: true,
        schedule: { type: "interval", everyMs: 10 * 60_000 },
        projectId: "project-recovered",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(Effect.flatMap(service.upsert));
      yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'failed', next_run_at = NULL
        WHERE task_id = ${task.id}
      `;
      return task.id;
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));

    const [recovered] = yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return (yield* service.list()).tasks;
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));

    expect(recovered).toMatchObject({
      id: taskId,
      enabled: true,
      nextRunAt: "2026-07-01T12:10:00.000Z",
    });
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);
