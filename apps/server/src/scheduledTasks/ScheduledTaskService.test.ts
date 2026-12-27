import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ScheduledTaskError, ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const isScheduledTaskError = Schema.is(ScheduledTaskError);

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      // Ids that cannot decode as ScheduledTaskId — empty, whitespace-only,
      // and NULL (SQLite's TEXT primary key admits it).
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      // An unparseable next_run_at sorts before every real timestamp, so it
      // passes the due filter and would defect the poll if not skipped.
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    // Corrupt rows sort between the healthy due rows; each is skipped with a
    // warning instead of stopping the poll.
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    // The typed diagnostic carries a taskId only when the stored id itself
    // decodes; the corrupt-id rows are still skipped, not fatal.
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      // An interval that decodes but overflows the representable DateTime
      // range must not defect recovery or the poll.
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        // Hours past its time of day: this one waits for its next day.
        {
          id: "stuck-late",
          next: "2026-09-09T06:00:00.000Z",
          status: "running",
          scheduleJson: '{"type":"fixed_time","timeOfDay":"06:00"}',
        },
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        // A due row with an unparseable next_run_at must not defect the poll
        // before the healthy due tasks run.
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      // it.effect freezes the clock; pin it just past the seeded due time so
      // the poll sees the rows as due.
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      // Observe the other dispatches finishing while one launch is still held.
      const finishing = yield* Queue.unbounded<Fiber.Fiber<unknown, unknown>>();
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: ({ commandId }) =>
                    Effect.gen(function* () {
                      if (commandId.startsWith("scheduled-task:due-third:")) {
                        yield* Deferred.succeed(lastDispatched, undefined);
                        yield* Deferred.await(releaseLast);
                      } else {
                        yield* Queue.offer(finishing, yield* Effect.fiber);
                      }
                      return yield* Effect.die(new Error("test launch failure"));
                    }),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          // The poll loop delays before its first pass, so the frozen test
          // clock must advance once to trigger it.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          for (let n = 0; n < 5; n++) yield* Fiber.await(yield* Queue.take(finishing));
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 10);
      // A decodable stuck run whose time has long passed is rescheduled for its
      // next occurrence; the undecodable row is released without running.
      // A NULL id must still match its own row — `= NULL` never does.
      assert.equal(byId.get("stuck-late")?.last_run_status, "failed");
      assert.isAbove(Date.parse(byId.get("stuck-late")?.next_run_at ?? ""), Date.parse(now));
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      for (const id of ["stuck-late", "stuck-corrupt", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      // The healthy due tasks and the stuck runs that are still due were
      // dispatched and recorded failed runs; the corrupt due row was skipped
      // without running.
      for (const id of ["due-healthy", "due-huge", "due-second", "stuck-valid", "stuck-huge"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.equal(row?.last_run_error, "Could not send the message.");
        assert.equal(row?.run_count, 1);
      }
      assert.isAbove(Date.parse(byId.get("stuck-valid")?.next_run_at ?? ""), Date.parse(now));
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.isNull(byId.get("stuck-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(
      Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
    ),
);

it.effect(
  "treats a next_run_at corrupted before the dispatch re-read as not due instead of defecting the poll",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      for (const row of [
        { id: "run-a", next: now, status: "never" },
        { id: "run-b-victim", next: now, status: "never" },
        { id: "run-c", next: now, status: "never" },
        { id: "run-d", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const reading = new Set<unknown>();
      const readers = yield* Queue.unbounded<Fiber.Fiber<unknown, unknown>>();
      // Corrupt the row after the poll's snapshot but just before the victim reads it.
      // This works regardless of which of the independent dispatches runs first.
      const corruptOnRead: Statement.Transformer = (statement, _sql, fiber) =>
        Effect.gen(function* () {
          const [query, params] = statement.compile();
          if (
            query.trimStart().startsWith("SELECT") &&
            /FROM scheduled_tasks\s+WHERE task_id =/.test(query) &&
            String(params[0]).startsWith("run-") &&
            !reading.has(params[0])
          ) {
            reading.add(params[0]);
            yield* Queue.offer(readers, fiber);
            if (params[0] === "run-b-victim") {
              yield* sql`UPDATE scheduled_tasks SET next_run_at = '' WHERE task_id = 'run-b-victim'`.pipe(
                Effect.orDie,
              );
            }
          }
          return statement;
        });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.update(dispatched, (n) => n + 1).pipe(
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          yield* TestClock.adjust("6 seconds");
          for (let n = 0; n < 4; n++) yield* Fiber.await(yield* Queue.take(readers));
          assert.equal(yield* Ref.get(dispatched), 3);
          const rows = yield* sql<{
            task_id: string;
            last_run_status: string;
            next_run_at: string | null;
            run_count: number;
          }>`SELECT task_id, last_run_status, next_run_at, run_count
             FROM scheduled_tasks ORDER BY task_id`;
          const byId = new Map(rows.map((row) => [row.task_id, row]));
          const victim = byId.get("run-b-victim");
          assert.equal(victim?.last_run_status, "never");
          assert.equal(victim?.run_count, 0);
          assert.equal(victim?.next_run_at, "");
          for (const id of ["run-a", "run-c"]) {
            const row = byId.get(id);
            assert.equal(row?.last_run_status, "failed");
            assert.equal(row?.run_count, 1);
          }
        }).pipe(Effect.provideService(Statement.CurrentTransformer, corruptOnRead)),
      );
    }).pipe(
      Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
    ),
);

it.effect("does not overwrite a concurrent schedule edit while skipping a missed run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const due = "2026-09-09T12:00:00.000Z";
    const now = "2026-09-09T12:20:00.000Z";
    const postponed = "2026-09-09T18:30:00.000Z";
    for (const id of ["run-a", "run-b-victim", "run-c"]) {
      yield* insertRow(
        sql,
        {
          id,
          next: due,
          enabled: 1,
          status: "never",
          ...(id === "run-b-victim"
            ? { scheduleJson: '{"type":"fixed_time","timeOfDay":"12:00"}' }
            : {}),
        },
        due,
      );
    }
    yield* TestClock.setTime(Date.parse(now));
    const reachedEnd = yield* Deferred.make<void>();
    const releaseLast = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        let launches = 0;
        yield* Layer.build(
          ScheduledTaskService.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Effect.gen(function* () {
                      if (++launches === 1) {
                        // The due list already contains the old fixed-time schedule.
                        yield* sql`UPDATE scheduled_tasks
                SET next_run_at = ${postponed}, updated_at = ${now},
                    schedule_json = '{"type":"fixed_time","timeOfDay":"14:30"}'
                WHERE task_id = 'run-b-victim'`.pipe(Effect.orDie);
                      } else {
                        yield* Deferred.succeed(reachedEnd, undefined);
                        yield* Deferred.await(releaseLast);
                      }
                      return yield* Effect.die(new Error("test launch failure"));
                    }),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(reachedEnd);
        const [victim] = yield* sql<{ next_run_at: string; run_count: number }>`
        SELECT next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'run-b-victim'
      `;
        assert.equal(victim?.next_run_at, postponed);
        assert.equal(victim?.run_count, 0);
        yield* Deferred.succeed(releaseLast, undefined);
      }),
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("an interruption at the task reservation leaves the next run available", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () => Ref.update(launches, (n) => n + 1).pipe(Effect.as({} as never)),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "task:interrupted-reservation",
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project:test",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      const add = Set.prototype.add;
      let interrupted = false;
      const first = yield* Effect.gen(function* () {
        // Vitest spies use Set.add internally, so inject directly and restore below.
        using _reserve = {
          [Symbol.dispose]: () => {
            // oxlint-disable-next-line no-extend-native -- Restore the reservation interruption hook.
            Set.prototype.add = add;
          },
        };
        // oxlint-disable-next-line no-extend-native -- Interrupt exactly at reservation; Vitest spies themselves use Set.add.
        Set.prototype.add = function <T>(this: Set<T>, value: T) {
          add.call(this, value);
          if (value === task.id && !interrupted) {
            interrupted = true;
            Fiber.getCurrent()?.interruptUnsafe();
          }
          return this;
        };
        return yield* service
          .runNow({ id: task.id })
          .pipe(Effect.forkChild, Effect.flatMap(Fiber.await));
      });
      assert.isTrue(interrupted);
      assert.isTrue(Exit.hasInterrupts(first));
      yield* service.runNow({ id: task.id });
      assert.equal(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);

it.effect("startup cancels only paused or deleted repeats in active chats", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const queuedAt = "2026-09-09T11:00:00.000Z";

    const insertThread = (id: string, archivedAt: string | null = null) =>
      sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project:test', ${id}, 'codex', 'full-access',
            'default', ${queuedAt}, ${now}, ${archivedAt}, NULL,
            ${JSON.stringify({ id })}
          )
        `;

    const insertQueued = (input: {
      threadId: string;
      runId: string;
      ordinal: number;
      messageId: string;
      taskId: string;
      createdAt: string;
    }) =>
      Effect.all([
        sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming,
              created_at, updated_at, payload_json
            ) VALUES (
              ${input.messageId}, ${input.threadId}, ${input.runId}, NULL, 'user', 0,
              ${input.createdAt}, ${input.createdAt},
              ${JSON.stringify({ id: input.messageId, scheduledTaskId: input.taskId })}
            )
          `,
        sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              ${input.runId}, ${input.threadId}, ${input.ordinal}, 'codex', NULL, 'queued',
              ${input.createdAt}, NULL,
              ${JSON.stringify({ id: input.runId, userMessageId: input.messageId })}
            )
          `,
      ]);

    yield* insertThread("thread:local");
    yield* insertRow(sql, { id: "task:paused", enabled: 0, next: null, status: "never" }, now);
    yield* insertQueued({
      threadId: "thread:local",
      runId: "run:deleted-repeat",
      ordinal: 1,
      messageId: "scheduled-task-message:task:deleted:2026-09-09T11:00:00.000Z:scheduled",
      taskId: "task:deleted",
      createdAt: queuedAt,
    });
    yield* insertQueued({
      threadId: "thread:local",
      runId: "run:paused-repeat",
      ordinal: 2,
      messageId: "scheduled-task-message:task:paused:2026-09-09T11:00:00.000Z:scheduled",
      taskId: "task:paused",
      createdAt: queuedAt,
    });
    yield* insertQueued({
      threadId: "thread:local",
      runId: "run:once",
      ordinal: 3,
      messageId: "scheduled-task-message:task:paused:once:2026-09-09T11:00:00.000Z",
      taskId: "task:paused",
      createdAt: queuedAt,
    });
    yield* insertQueued({
      threadId: "thread:local",
      runId: "run:manual",
      ordinal: 4,
      messageId: "scheduled-task-message:task:paused:manual:cmd-1",
      taskId: "task:paused",
      createdAt: queuedAt,
    });
    yield* insertQueued({
      threadId: "thread:local",
      runId: "run:webhook",
      ordinal: 5,
      messageId: "scheduled-task-message:task:paused:webhook:deliv-1",
      taskId: "task:paused",
      createdAt: queuedAt,
    });

    yield* insertThread("thread:archived-source", now);
    yield* insertQueued({
      threadId: "thread:archived-source",
      runId: "run:archived-source",
      ordinal: 1,
      messageId: "scheduled-task-message:task:paused:2026-09-09T10:00:00.000Z:scheduled",
      taskId: "task:paused",
      createdAt: queuedAt,
    });

    const withdrawn: Array<string> = [];
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "queued-run.cancel") withdrawn.push(String(command.runId));
            return { sequence: 1 } as never;
          }),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
    );
    yield* Effect.scoped(Layer.build(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))));

    assert.deepEqual(withdrawn.toSorted(), ["run:deleted-repeat", "run:paused-repeat"]);
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, ScheduledTaskStateTest.layer)),
  ),
);
