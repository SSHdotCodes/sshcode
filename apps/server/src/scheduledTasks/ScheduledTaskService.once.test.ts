import * as ScheduledTaskState from "./ScheduledTaskState.ts";
import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput, type ScheduledTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTasks from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);
const input = decodeInput({
  commandId: "scheduled-message-test",
  title: "Follow up",
  prompt: "Review the result.",
  enabled: true,
  schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z" },
  projectId: "project:test",
  threadId: "thread:test",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});

const makeHarness = (
  options: {
    readonly raceAtClaim?: boolean;
    readonly targetAlreadyUsed?: boolean;
    readonly nonGit?: boolean;
    readonly checkingProject?: Effect.Effect<void>;
    /** What the project calls its main branch. */
    readonly mainBranch?: string;
    /** Runs in place of a send until it is cleared, like a dispatch the server is still working on. */
    readonly holdSend?: Ref.Ref<Effect.Effect<void> | null>;
    /** What the target chat holds, for the look at its queue before a repeating send. */
    readonly records?: Ref.Ref<object>;
  } = {},
) =>
  Effect.gen(function* () {
    const poll = yield* Ref.make(Effect.void);
    const sends: Array<
      Parameters<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>[0]
    > = [];
    const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
    let targetReads = 0;
    const acceptedReceipts = new Set<string>();
    const rejectedReceipts = new Set<string>();
    const acceptedMessages = new Set<string>();
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            yield* Ref.set(poll, work.pipe(Effect.provideContext(context), Effect.ignoreCause));
          }),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        sendToThread: (send) =>
          Effect.gen(function* () {
            const hold = options.holdSend === undefined ? null : yield* Ref.get(options.holdSend);
            if (hold !== null) yield* hold;
            sends.push(send);
            acceptedReceipts.add(send.commandId);
            acceptedMessages.add(send.messageId);
            return {} as never;
          }),
        getThreadRecords: () =>
          (options.records === undefined
            ? Effect.succeed({ runs: [], messages: [] })
            : Ref.get(options.records)) as never,
        hasReceipt: (commandId, settings) =>
          Effect.succeed(
            acceptedReceipts.has(commandId) ||
              (settings?.acceptedOnly !== true && rejectedReceipts.has(commandId)),
          ),
        getProjectThreadRecords: (target, fields) =>
          target.projectId !== input.projectId
            ? Effect.fail(new ThreadManagement.ThreadManagementThreadNotFoundError(target))
            : Effect.sync(
                () =>
                  ({
                    runs:
                      options.targetAlreadyUsed ||
                      (options.raceAtClaim &&
                        fields.some((field) => field === "runs") &&
                        targetReads++ > 0)
                        ? [{}]
                        : [],
                  }) as never,
              ),
        getMessageCount: () => Effect.succeed(0),
      }),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        isNonGitProject: () =>
          (options.checkingProject ?? Effect.void).pipe(Effect.as(options.nonGit === true)),
        mainBranch: () => Effect.succeed(options.mainBranch ?? "main"),
        launch: (launch) =>
          Effect.sync(() => {
            launches.push(launch);
            if (options.raceAtClaim) rejectedReceipts.add(launch.commandId);
            else {
              acceptedReceipts.add(launch.commandId);
              acceptedReceipts.add(`${launch.commandId}:initial-message`);
              if (launch.initialMessage?.messageId)
                acceptedMessages.add(launch.initialMessage.messageId);
            }
          }).pipe(
            Effect.andThen(
              options.raceAtClaim
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchError({
                      operation: "update-thread",
                      commandId: launch.commandId,
                      projectId: launch.projectId,
                      cause: "Thread is no longer empty",
                    }),
                  )
                : Effect.succeed({} as never),
            ),
          ),
      }),
    );
    const layer = ScheduledTasks.layer.pipe(Layer.provide(dependencies));

    const tick = ScheduledTaskStateTest.runTick(Ref.get(poll).pipe(Effect.flatten));
    return { layer, tick, sends, launches, acceptedMessages };
  });

it.effect(
  "delivers overdue one-shot messages once without a client and keeps recurring jobs queued",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness();
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const { task } = yield* tasks.upsert(input);
        yield* h.tick;
        expect(h.sends).toHaveLength(0);
        // One-shot messages catch up even days late; daily automation's grace window does not apply.
        yield* TestClock.setTime(Date.parse("2027-01-17T12:00:00.000Z"));
        yield* h.tick;
        expect(h.sends).toHaveLength(1);
        expect(h.sends[0]).toMatchObject({
          threadId: "thread:test",
          text: input.prompt,
          mode: "auto",
          scheduledTaskId: task.id,
        });
        // The chat it is bound to keeps its own model, whatever the schedule stored.
        expect(h.sends[0]).not.toHaveProperty("modelSelection");
        const delivered = (yield* tasks.list()).tasks[0]!;
        expect(delivered).toMatchObject({
          lastRunStatus: "succeeded",
          runCount: 1,
          nextRunAt: null,
        });
        yield* h.tick;
        yield* tasks.setEnabled({ id: task.id, enabled: false });
        yield* tasks.setEnabled({ id: task.id, enabled: true });
        yield* h.tick;
        expect(h.sends).toHaveLength(1);

        const recurring = yield* tasks.upsert({
          ...input,
          commandId: undefined,
          schedule: { type: "interval", everyMs: 60_000 },
        });
        yield* tasks.runNow({ id: recurring.task.id });
        expect(h.sends[1]?.mode).toBe("queue");
        expect(h.sends[1]).not.toHaveProperty("modelSelection");
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("keeps one pending message when a reopened dialog retries with a new id", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const retry = decodeInput({ ...input, commandId: "retry-from-reopened-dialog" });
      const replies = yield* Effect.all([tasks.upsert(input), tasks.upsert(retry)], {
        concurrency: 2,
      });
      expect(replies[0].task.id).toBe(replies[1].task.id);
      expect((yield* tasks.list()).tasks).toHaveLength(1);

      // The same words at a different time and other messages at this time are new.
      yield* tasks.upsert(
        decodeInput({
          ...input,
          commandId: "later",
          schedule: { type: "once", runAt: "2027-01-15T16:30:00.000Z" },
        }),
      );
      yield* tasks.upsert(
        decodeInput({ ...input, commandId: "other", prompt: "Another message." }),
      );
      expect((yield* tasks.list()).tasks).toHaveLength(3);
      yield* TestClock.setTime(Date.parse("2027-01-15T15:00:00.000Z"));
      yield* h.tick;
      expect(h.sends.filter((send) => send.text === input.prompt)).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a save already in progress cannot move the next run back", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      checkingProject: Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      ),
    });
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const schedule = { type: "interval", everyMs: 60_000 } as const;
      const { task } = yield* tasks.upsert({ ...input, schedule });
      const saving = yield* tasks
        .upsert({
          ...input,
          id: task.id,
          schedule,
          expectedEditMark: task.editMark,
          title: "Renamed",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* TestClock.setTime(Date.parse(task.nextRunAt!));
      yield* h.tick;
      const next = (yield* tasks.list()).tasks[0]!.nextRunAt;
      expect(next).not.toBe(task.nextRunAt);
      yield* Deferred.succeed(resume, undefined);
      const saved = yield* Fiber.join(saving);
      expect(saved.task).toMatchObject({ title: "Renamed", runCount: 1, nextRunAt: next });
      yield* h.tick;
      expect(h.sends).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a run while a form is open leaves its edit and delete valid", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert(input);
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:01.000Z"));
      yield* h.tick;
      const saved = yield* tasks.upsert({
        ...input,
        id: task.id,
        title: "Updated follow-up",
        expectedEditMark: task.editMark,
      });
      expect(saved.task).toMatchObject({
        title: "Updated follow-up",
        runCount: 1,
        nextRunAt: null,
      });
      yield* h.tick;
      expect(h.sends).toHaveLength(1);

      const recurring = yield* tasks.upsert({
        ...input,
        commandId: undefined,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      yield* TestClock.adjust("1 second");
      yield* tasks.runNow({ id: recurring.task.id });
      yield* tasks.delete({ id: recurring.task.id, expectedEditMark: recurring.task.editMark });
      expect((yield* tasks.list()).tasks.map((row) => row.id)).toEqual([task.id]);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("rejects a new schedule in the wrong project before saving its command", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const wrongProject = decodeInput({ ...input, projectId: "project:elsewhere" });
      const error = yield* tasks.upsert(wrongProject).pipe(Effect.flip);
      expect(error.message).toBe("This chat isn't in that project. Keep the chat's project.");
      expect((yield* tasks.list()).tasks).toEqual([]);
      const { task } = yield* tasks.upsert(input);
      expect(task.projectId).toBe(input.projectId);
      expect((yield* tasks.list()).tasks).toEqual([task]);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("rejects a project change that would strand a schedule in another chat's project", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const recurring = { ...input, schedule: { type: "interval" as const, everyMs: 60_000 } };
      const { task } = yield* tasks.upsert(recurring);
      const wrongProject = decodeInput({
        ...recurring,
        id: task.id,
        projectId: "project:elsewhere",
      });
      const result = yield* tasks.upsert(wrongProject).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* tasks.list()).tasks).toEqual([task]);
      yield* tasks.runNow({ id: task.id });
      expect(h.sends).toMatchObject([{ threadId: task.threadId, projectId: task.projectId }]);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a replayed create preserves a later edit and pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert(input);
      yield* tasks.upsert({ ...input, id: task.id, prompt: "Changed", enabled: false });
      const replay = yield* tasks.upsert(input);
      expect(replay.task).toMatchObject({
        id: task.id,
        prompt: "Changed",
        enabled: false,
        nextRunAt: null,
      });
      yield* TestClock.setTime(Date.parse("2027-01-15T15:00:00.000Z"));
      yield* h.tick;
      expect(h.sends).toHaveLength(0);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect.each(["edit", "toggle"] as const)(
  "resumes a paused one-shot occurrence after an earlier occurrence ran (%s)",
  (reenable) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness();
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const { task } = yield* tasks.upsert(input);
        yield* tasks.runNow({ id: task.id });
        const schedule = { type: "once", runAt: "2027-01-16T14:30:00.000Z" } as const;
        yield* tasks.upsert({ ...input, id: task.id, schedule, enabled: false });
        expect((yield* tasks.list()).tasks[0]).toMatchObject({
          enabled: false,
          lastRunStatus: "never",
          lastRunAt: null,
          runCount: 1,
        });
        yield* TestClock.setTime(Date.parse(schedule.runAt) + 5_000);
        yield* h.tick;
        expect(h.sends).toHaveLength(1);
        const resumed =
          reenable === "edit"
            ? yield* tasks.upsert({ ...input, id: task.id, schedule, enabled: true })
            : yield* tasks.setEnabled({ id: task.id, enabled: true });
        expect(resumed.task.nextRunAt).toBe(schedule.runAt);
        yield* h.tick;
        yield* h.tick;
        expect(h.sends).toHaveLength(2);
        expect(h.acceptedMessages.size).toBe(2);
        expect((yield* tasks.list()).tasks[0]).toMatchObject({ runCount: 2, nextRunAt: null });
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("resumes a one-shot that replaced a recurring schedule after history expired", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert({
        ...input,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      yield* tasks.runNow({ id: task.id });
      yield* tasks.upsert({ ...input, id: task.id, enabled: false });
      yield* (yield* ScheduledTaskState.ScheduledTaskState).update((state) => ({
        ...state,
        runs: [],
      }));
      const resumed = yield* tasks.setEnabled({ id: task.id, enabled: true });
      expect(resumed.task.nextRunAt).toBe("2027-01-15T14:30:00.000Z");
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("replays the same durable dispatch identity after a restart interrupted completion", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    let id: ScheduledTaskId | undefined;
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const created = yield* tasks.upsert(input);
      id = created.task.id;
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:05.000Z"));
      yield* h.tick;
    }).pipe(Effect.provide(h.layer));
    const sql = yield* SqlClient.SqlClient;
    // Crash window: orchestrator accepted the message but the task completion did not commit.
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', run_count = 0, next_run_at = ${input.schedule.type === "once" ? input.schedule.runAt : ""} WHERE task_id = ${id}`;
    yield* TestClock.setTime(Date.parse("2027-01-16T20:00:00.000Z"));
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      yield* h.tick;
      expect(h.sends).toHaveLength(2);
      expect(h.sends[1]?.commandId).toBe(h.sends[0]?.commandId);
      expect(h.sends[1]?.messageId).toBe(h.sends[0]?.messageId);
      expect((yield* tasks.list()).tasks[0]).toMatchObject({
        nextRunAt: null,
        lastRunStatus: "succeeded",
        runCount: 1,
      });
      yield* h.tick;
      expect(h.sends).toHaveLength(2);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("prepares a persisted draft target through the normal launch path on delivery", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      yield* tasks.upsert({
        ...input,
        schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:05.000Z"));
      yield* h.tick;
      expect(h.sends).toHaveLength(0);
      expect(h.launches).toHaveLength(1);
      expect(h.launches[0]).toMatchObject({
        threadId: "thread:test",
        reuseExistingThread: true,
        workspaceStrategy: { type: "worktree", baseRef: "main" },
        initialMessage: { text: input.prompt, attachments: [] },
      });
      const task = (yield* tasks.list()).tasks[0]!;
      expect((yield* tasks.runNow({ id: task.id })).task.lastRunStatus).toBe("succeeded");
      expect(h.sends).toHaveLength(0);
      expect(h.launches).toHaveLength(2);
      expect(h.acceptedMessages.size).toBe(1);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("runs a task saved with a worktree in a non-Git project at its folder", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness({ nonGit: true });
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const saved = yield* tasks.upsert({
        ...input,
        schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      expect(saved.task.workspaceStrategy).toEqual({ type: "root" });
      // A task stored with a worktree before this rule still runs in the folder.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET workspace_strategy_json = ${JSON.stringify({ type: "worktree", baseRef: "main" })}`;
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:05.000Z"));
      yield* h.tick;
      expect(h.launches).toHaveLength(1);
      expect(h.launches[0]?.workspaceStrategy).toEqual({ type: "root" });
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("starts a task saved from main in a project whose main branch has another name", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness({ mainBranch: "master" });
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const schedule = {
        type: "once" as const,
        runAt: "2027-01-15T14:30:00.000Z",
        prepareWorkspace: true,
      };
      const save = (baseRef: string) =>
        tasks.upsert({
          ...input,
          schedule,
          workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true },
        });
      // A branch somebody picked stays as it is.
      const picked = yield* save("release");
      expect(picked.task.workspaceStrategy).toMatchObject({ baseRef: "release" });
      yield* tasks.delete({ id: picked.task.id });
      const saved = yield* save("main");
      expect(saved.task.workspaceStrategy).toEqual({
        type: "worktree",
        baseRef: "master",
        startFromOrigin: true,
      });
      // A task stored with "main" before this rule still finds the branch.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET workspace_strategy_json = ${JSON.stringify({ type: "worktree", baseRef: "main" })}`;
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:05.000Z"));
      yield* h.tick;
      expect(h.launches.map((launch) => launch.workspaceStrategy)).toEqual([
        { type: "worktree", baseRef: "master" },
      ]);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect(
  "rejects past delivery times, honors edits and cancellations, and keeps failed prompts visible",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness();
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const past = yield* tasks
          .upsert({ ...input, schedule: { type: "once", runAt: "2027-01-14T12:00:00.000Z" } })
          .pipe(Effect.flip);
        expect(past.message).toBe("Choose a future date and time for the message.");
        const { task } = yield* tasks.upsert(input);
        yield* tasks.upsert({
          ...input,
          id: task.id,
          requireExisting: true,
          prompt: "Updated prompt",
          schedule: { type: "once", runAt: "2027-01-16T14:30:00.000Z" },
        });
        yield* TestClock.setTime(Date.parse("2027-01-15T15:00:00.000Z"));
        yield* h.tick;
        expect(h.sends).toHaveLength(0);
        yield* tasks.delete({ id: task.id });
        yield* TestClock.setTime(Date.parse("2027-01-17T15:00:00.000Z"));
        yield* h.tick;
        expect(h.sends).toHaveLength(0);
      }).pipe(Effect.provide(h.layer));
      // A failed dispatch is terminal and reviewable; it does not silently drop the saved prompt.
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const created = yield* tasks.upsert({
          ...input,
          schedule: { type: "once", runAt: "2027-01-18T12:00:00.000Z" },
        });
        yield* TestClock.setTime(Date.parse("2027-01-18T12:00:05.000Z"));
        yield* tasks.runNow({ id: created.task.id });
        expect((yield* tasks.list()).tasks[0]).toMatchObject({
          id: created.task.id,
          prompt: input.prompt,
          lastRunStatus: "failed",
          nextRunAt: null,
        });
      }).pipe(
        Effect.provide(
          ScheduledTasks.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeCrypto.layer,
                Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
                Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getProjectThreadRecords: () => Effect.succeed({} as never),
                  sendToThread: () => Effect.die("fixture dispatch failure"),
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("delivers to a draft another send claimed between the empty check and launch", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness({ raceAtClaim: true });
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert({
        ...input,
        schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
      });
      const result = yield* tasks.runNow({ id: task.id });
      expect(result.task.lastRunStatus).toBe("succeeded");
      expect(h.launches).toHaveLength(1);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0]).toMatchObject({
        threadId: input.threadId,
        text: input.prompt,
        mode: "auto",
        commandId: `${h.launches[0]?.commandId}:initial-message`,
      });
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect.each(["already used", "claim race"] as const)(
  "replays a prepared draft's normal delivery after Run now and restart: %s",
  (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness(
        scenario === "already used" ? { targetAlreadyUsed: true } : { raceAtClaim: true },
      );
      const taskId = yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const { task } = yield* tasks.upsert({
          ...input,
          schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
        });
        expect((yield* tasks.runNow({ id: task.id })).task.lastRunStatus).toBe("succeeded");
        const replay = yield* tasks.runNow({ id: task.id });
        expect(replay.task.lastRunStatus).toBe("succeeded");
        expect(h.acceptedMessages.size).toBe(1);
        expect(replay.task.runCount).toBe(1);
        expect((yield* tasks.list()).tasks[0]?.runCount).toBe(1);
        expect(h.launches).toHaveLength(scenario === "already used" ? 0 : 1);
        return task.id;
      }).pipe(Effect.provide(h.layer));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', run_count = 0, next_run_at = '2027-01-15T14:30:00.000Z' WHERE task_id = ${taskId}`;
      yield* TestClock.setTime(Date.parse("2027-01-16T12:00:00.000Z"));
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* h.tick;
        expect((yield* tasks.list()).tasks[0]).toMatchObject({
          nextRunAt: null,
          lastRunStatus: "succeeded",
          runCount: 1,
        });
        expect(h.acceptedMessages.size).toBe(1);
        expect(new Set(h.sends.map((send) => send.commandId)).size).toBe(1);
        expect(h.launches).toHaveLength(scenario === "already used" ? 0 : 1);
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("counts each one-time occurrence once even when the schedule is edited back", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert(input);
      expect((yield* tasks.runNow({ id: task.id })).task.runCount).toBe(1);
      yield* tasks.upsert({
        ...input,
        id: task.id,
        schedule: { type: "once", runAt: "2027-01-16T14:30:00.000Z" },
      });
      expect((yield* tasks.runNow({ id: task.id })).task.runCount).toBe(2);
      yield* tasks.upsert({ ...input, id: task.id });
      expect((yield* tasks.runNow({ id: task.id })).task.runCount).toBe(2);
      expect(h.acceptedMessages.size).toBe(2);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("records the scheduled time and skipped outcome for a missed fixed-time occurrence", () =>
  Effect.gen(function* () {
    const due = DateTime.makeZonedUnsafe(
      { year: 2027, month: 1, day: 15, hour: 12, minute: 0, second: 0, millisecond: 0 },
      {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.subtract(due, { minutes: 1 })));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        threadId: undefined,
        schedule: { type: "fixed_time", timeOfDay: "12:00" },
      });
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(due, { minutes: 20 })));
      yield* h.tick;
      const history = yield* service.listRuns({ id: task.id });
      expect(history.runs[0]).toMatchObject({
        scheduledAt: DateTime.formatIso(DateTime.toUtc(due)),
        dispatchStatus: "skipped",
        runStatus: null,
      });
      expect(h.launches).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
      const missedRunAt = Effect.map(service.list(), ({ tasks }) => tasks[0]?.missedRunAt);
      expect(yield* missedRunAt).toBe(DateTime.formatIso(DateTime.toUtc(due)));
      yield* service.runNow({ id: task.id });
      expect(yield* missedRunAt).toBeUndefined();
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a schedule that keeps skipping never pushes its real runs out of the list", () =>
  Effect.gen(function* () {
    const late = DateTime.makeZonedUnsafe(
      { year: 2027, month: 1, day: 15, hour: 12, minute: 20, second: 0, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.subtract(late, { days: 1 })));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* service.upsert({
        ...input,
        threadId: undefined,
        schedule: { type: "fixed_time", timeOfDay: "12:00" },
      });
      yield* service.runNow({ id: task.id });
      for (let day = 0; day < 52; day += 1) {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(late, { days: day })));
        yield* h.tick;
      }
      const { runs } = yield* service.listRuns({ id: task.id });
      const statuses = runs.map((run) => run.dispatchStatus);
      expect(statuses.filter((status) => status === "skipped")).toHaveLength(10);
      expect(statuses.at(-1)).toBe("dispatched");
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a message scheduled from a new chat on Auto picks its model when it is sent", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const asked: unknown[] = [];
      const pick = {
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
      } as never;
      yield* tasks.useAutoModel((question) =>
        Effect.sync(() => {
          asked.push(question);
          return pick;
        }),
      );
      const { task } = yield* tasks.upsert({
        ...input,
        autoModel: true,
        schedule: { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true },
      });
      expect(task.autoModel).toBe(true);
      // Its model is only what it falls back to; nothing is picked before it is time.
      expect(task.modelSelection).toEqual(input.modelSelection);
      // An older client saves the task without knowing about Auto: it stays on it until that
      // client gives it a model.
      const edit = {
        ...input,
        commandId: undefined,
        id: task.id,
        requireExisting: true,
        schedule: task.schedule as never,
      };
      expect((yield* tasks.upsert(edit)).task.autoModel).toBe(true);
      const model = { ...input.modelSelection, model: "another-model" };
      expect((yield* tasks.upsert({ ...edit, modelSelection: model })).task).not.toHaveProperty(
        "autoModel",
      );
      yield* tasks.upsert({ ...edit, autoModel: true });
      yield* TestClock.setTime(Date.parse("2027-01-15T14:30:05.000Z"));
      yield* h.tick;
      expect(h.launches[0]).toMatchObject({ threadId: "thread:test", reuseExistingThread: true });
      expect(asked).toEqual([]);
      expect(yield* h.launches[0]!.pickModel!).toBe(pick);
      expect(asked).toMatchObject([{ text: input.prompt, fallback: input.modelSelection }]);

      const named = yield* tasks.upsert({
        ...input,
        commandId: undefined,
        schedule: { type: "once", runAt: "2027-01-16T14:30:00.000Z", prepareWorkspace: true },
      });
      expect(named.task).not.toHaveProperty("autoModel");
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

const daily = { type: "fixed_time", timeOfDay: "09:00" } as const;
const everyHour = { type: "interval", everyMs: 3_600_000 } as const;

it.effect.each(["pause", "postpone"] as const)(
  "lets %s win while the scheduler saves the due message to history",
  (action) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness();
      const saving = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let delayHistory = false;
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const { task } = yield* tasks.upsert(input);
        yield* TestClock.setTime(Date.parse(task.nextRunAt!));
        delayHistory = true;
        const tick = yield* h.tick.pipe(Effect.forkScoped);
        yield* Deferred.await(saving);
        const { task: edited } =
          action === "pause"
            ? yield* tasks.setEnabled({ id: task.id, enabled: false })
            : yield* tasks.upsert({
                ...input,
                id: task.id,
                schedule: { type: "once", runAt: "2027-01-16T14:30:00.000Z" },
              });
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(tick);
        expect(h.sends).toHaveLength(0);
        expect((yield* tasks.list()).tasks[0]).toMatchObject({
          nextRunAt: edited.nextRunAt,
          lastRunStatus: "never",
          runCount: 0,
        });
        expect((yield* tasks.listRuns({ id: task.id })).runs).toMatchObject([
          { scheduledAt: task.nextRunAt, dispatchStatus: "skipped" },
        ]);
        if (action === "pause") yield* tasks.setEnabled({ id: task.id, enabled: true });
        else yield* TestClock.setTime(Date.parse(edited.nextRunAt!));
        yield* h.tick;
        yield* h.tick;
        expect(h.sends).toHaveLength(1);
      }).pipe(
        Effect.provide(h.layer),
        Effect.updateService(ScheduledTaskState.ScheduledTaskState, (state) => ({
          ...state,
          update: (change) =>
            !delayHistory
              ? state.update(change)
              : Deferred.succeed(saving, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.andThen(state.update(change)),
                ),
        })),
      );
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect.each(["sleep", "crash"] as const)(
  "keeps today's fixed time after a long %s missed an earlier one",
  (reason) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const h = yield* makeHarness();
      const { task } = yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        return yield* tasks.upsert({ ...input, schedule: daily });
      }).pipe(Effect.provide(h.layer));
      if (reason === "crash") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = next_run_at`;
      }
      const first = DateTime.setZone(
        DateTime.makeUnsafe(task.nextRunAt!),
        DateTime.zoneMakeLocal(),
      );
      const today = DateTime.add(first, { days: 3 });
      const due = DateTime.formatIso(DateTime.toUtc(today));
      yield* TestClock.setTime(DateTime.toEpochMillis(today) + 10 * 60_000);
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* h.tick;
        expect(h.sends.map((send) => send.commandId)).toEqual([
          `scheduled-task:${task.id}:${due}:scheduled`,
        ]);
        yield* h.tick;
        expect(h.sends).toHaveLength(1);
        expect((yield* tasks.list()).tasks[0]?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.toUtc(DateTime.add(today, { days: 1 }))),
        );
        expect((yield* tasks.listRuns({ id: task.id })).runs[0]).toMatchObject({
          scheduledAt: due,
          dispatchStatus: "dispatched",
        });
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a fixed time catches up once after days offline, even across another restart", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
    const h = yield* makeHarness();
    const { task } = yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      return yield* tasks.upsert(
        decodeInput({ ...input, schedule: { ...daily, runMissed: true } }),
      );
    }).pipe(Effect.provide(h.layer));
    const due = DateTime.setZone(DateTime.makeUnsafe(task.nextRunAt!), DateTime.zoneMakeLocal());
    const wake = DateTime.add(due, { days: 3, hours: 2 });
    yield* TestClock.setTime(DateTime.toEpochMillis(wake));
    for (let boot = 0; boot < 2; boot++) {
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* h.tick;
        yield* h.tick;
        if (boot === 0) {
          const saved = yield* tasks.upsert({
            ...input,
            id: task.id,
            expectedEditMark: task.editMark,
            schedule: task.schedule,
            title: "Renamed after catch-up",
          });
          expect(saved.task.title).toBe("Renamed after catch-up");
        }
        expect(h.sends).toHaveLength(1);
        expect((yield* tasks.list()).tasks[0]).toMatchObject({
          runCount: 1,
          nextRunAt: DateTime.formatIso(DateTime.toUtc(DateTime.add(due, { days: 4 }))),
        });
        expect((yield* tasks.listRuns({ id: task.id })).runs).toMatchObject([
          { scheduledAt: task.nextRunAt, dispatchStatus: "dispatched" },
        ]);
      }).pipe(Effect.provide(h.layer));
    }
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("an older editor keeps catch-up and a new editor can switch it off", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const { task } = yield* tasks.upsert(
        decodeInput({ ...input, schedule: { ...daily, runMissed: true } }),
      );
      const edit = { ...input, id: task.id, commandId: undefined, schedule: daily };
      expect((yield* tasks.upsert(edit)).task.schedule).toEqual({ ...daily, runMissed: true });
      const off = yield* tasks.upsert(
        decodeInput({ ...edit, schedule: { ...daily, runMissed: false } }),
      );
      expect(off.task.schedule).not.toMatchObject({ runMissed: true });
      expect(off.task.nextRunAt).toBe(task.nextRunAt);
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect.each([
  ["stop", daily],
  ["kill", daily],
  ["stop", everyHour],
  ["kill", everyHour],
] as const)(
  "a repeating run cut by a server %s is sent once the server is back",
  ([how, schedule]) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const reached = yield* Deferred.make<void>();
      const holdSend = yield* Ref.make<Effect.Effect<void> | null>(
        Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const h = yield* makeHarness({ holdSend });
      let due = "";
      const cut = yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const { task } = yield* tasks.upsert({ ...input, schedule });
        due = task.nextRunAt!;
        yield* TestClock.setTime(Date.parse(due) + 1_000);
        const tick = yield* h.tick.pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const [row] = yield* sql`SELECT * FROM scheduled_tasks`;
        yield* Fiber.interrupt(tick);
        return row!;
      }).pipe(Effect.provide(h.layer), Effect.scoped);
      expect(cut.last_run_status).toBe("running");
      // Nothing the server did while stopping reached the disk.
      if (how === "kill") yield* sql`UPDATE scheduled_tasks SET ${sql.update(cut)}`;
      else
        expect(yield* sql`SELECT last_run_error FROM scheduled_tasks`).toEqual([
          { last_run_error: "Run was interrupted by a server restart." },
        ]);
      expect(h.sends).toHaveLength(0);

      yield* Ref.set(holdSend, null);
      yield* TestClock.setTime(Date.parse(due) + 60_000);
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* h.tick;
        yield* h.tick;
        expect(h.sends.map((send) => send.commandId)).toEqual([
          `scheduled-task:${cut.task_id}:${due}:scheduled`,
        ]);
        const [task] = (yield* tasks.list()).tasks;
        expect(task).toMatchObject({ lastRunStatus: "succeeded", lastRunError: null, runCount: 1 });
        expect(Date.parse(task!.nextRunAt!)).toBeGreaterThan(Date.parse(due));
        expect((yield* tasks.listRuns({ id: task!.id })).runs).toMatchObject([
          { scheduledAt: due, dispatchStatus: "dispatched", error: null },
        ]);
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect(
  "a repeating run whose message went out before the crash is not reported as skipped",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2027-01-15T12:00:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const records = yield* Ref.make<object>({ runs: [], messages: [] });
      const h = yield* makeHarness({ records });
      const due = yield* Effect.gen(function* () {
        const { task } = yield* (yield* ScheduledTasks.ScheduledTaskService).upsert({
          ...input,
          schedule: everyHour,
        });
        yield* TestClock.setTime(Date.parse(task.nextRunAt!) + 1_000);
        yield* h.tick;
        return task.nextRunAt!;
      }).pipe(Effect.provide(h.layer));
      // Crash window: the chat was busy and queued the message, the task's completion did not commit.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', run_count = 0, next_run_at = ${due}`;
      const [sent] = h.sends;
      yield* Ref.set(records, {
        runs: [{ id: "run:waiting", status: "queued", userMessageId: sent!.messageId }],
        messages: [{ id: sent!.messageId, scheduledTaskId: sent!.scheduledTaskId, runId: null }],
      });
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* h.tick;
        // The same command again, which the chat answers from its receipt.
        expect(h.sends.map((send) => send.commandId)).toEqual([sent!.commandId, sent!.commandId]);
        expect(h.acceptedMessages.size).toBe(1);
        const [task] = (yield* tasks.list()).tasks;
        expect(task).toMatchObject({ lastRunStatus: "succeeded", lastRunError: null, runCount: 1 });
        expect((yield* (yield* ScheduledTaskState.ScheduledTaskState).read).runs).toMatchObject([
          { scheduledAt: due, dispatchStatus: "dispatched", error: null },
        ]);
        // The next hour still waits behind it.
        yield* TestClock.setTime(Date.parse(task!.nextRunAt!) + 1_000);
        yield* h.tick;
        expect(h.sends).toHaveLength(2);
      }).pipe(Effect.provide(h.layer));
    }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);

it.effect("a delayed interval cannot start outside its days or hours, but Run now can", () =>
  Effect.gen(function* () {
    const at = (day: number, hour: number, minute = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2027, month: 1, day, hour, minute, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    yield* TestClock.setTime(DateTime.toEpochMillis(at(15, 16, 30)));
    const h = yield* makeHarness();
    const schedule = { type: "interval", everyMs: 900_000, hours: "09:00-17:00", weekdays: [1, 5] };
    const { task } = yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      return yield* tasks.upsert(decodeInput({ ...input, schedule }));
    }).pipe(Effect.provide(h.layer));
    yield* TestClock.setTime(DateTime.toEpochMillis(at(16, 10)));
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      yield* h.tick;
      expect(h.sends).toHaveLength(0);
      const monday = DateTime.formatIso(DateTime.toUtc(at(18, 9)));
      expect((yield* tasks.list()).tasks[0]).toMatchObject({ nextRunAt: monday, schedule });
      expect((yield* tasks.listRuns({ id: task.id })).runs[0]?.dispatchStatus).toBe("skipped");
      const edit = {
        ...input,
        id: task.id,
        commandId: undefined,
        schedule: { type: "interval", everyMs: schedule.everyMs },
      };
      expect((yield* tasks.upsert(decodeInput(edit))).task.schedule).toEqual(schedule);
      yield* tasks.runNow({ id: task.id });
      expect(h.sends).toHaveLength(1);
      yield* TestClock.setTime(DateTime.toEpochMillis(at(18, 9)));
      yield* h.tick;
      yield* h.tick;
      expect(h.sends).toHaveLength(2);
      yield* TestClock.setTime(DateTime.toEpochMillis(at(18, 17)));
      yield* h.tick;
      expect(h.sends).toHaveLength(2);
      const cleared = yield* tasks.upsert(
        decodeInput({ ...edit, schedule: { ...edit.schedule, hours: null, weekdays: [] } }),
      );
      expect(cleared.task.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(18, 17, 15))));
    }).pipe(Effect.provide(h.layer));
  }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, ScheduledTaskStateTest.layer))),
);
