import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as QuietRuns from "./QuietRuns.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ScheduledTaskStateTest from "./ScheduledTaskState.testkit.ts";

const chat = ThreadId.make("chat");
const taskId = ScheduledTaskId.make("task:mail");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const decodeUpsert = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ runId: RunId, taskId: ScheduledTaskId })),
);

/** One server on a database: closing its scope and opening another is a restart. */
const server = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) => {
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer);
  const sink = EventSink.layer.pipe(Layer.provideMerge(stores));
  const quietRuns = QuietRuns.layer.pipe(Layer.provideMerge(sink));
  return ScheduledTaskService.layer.pipe(
    Layer.provideMerge(quietRuns),
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layerEvery("1 minute"),
        ScheduledTaskStateTest.layer,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getProjectThreadRecords: () => Effect.succeed({} as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(E2eDeviceStore.E2eDeviceStore)({ requireState: Effect.succeed("off") }),
      ),
    ),
    Layer.provideMerge(database),
  );
};
const memory = server(SqlitePersistence.layerMemory);

const saveSchedule = (fields: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const input = yield* decodeUpsert({
      id: taskId,
      title: "Mail",
      prompt: "Check the mail",
      enabled: true,
      schedule: { type: "interval", everyMs: 30 * 60_000 },
      projectId: "project",
      threadId: chat,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      ...fields,
    });
    return (yield* service.upsert(input)).task;
  });

const task = Effect.gen(function* () {
  const { tasks } = yield* (yield* ScheduledTaskService.ScheduledTaskService).list();
  return tasks.find((entry) => entry.id === taskId)!;
});
const asked = Effect.map(task, ({ pauseQuestion }) => pauseQuestion !== undefined);

let events = 0;
const write = (written: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id" | "occurredAt">>) =>
  Effect.gen(function* () {
    const occurredAt = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: written.map(
        (event) =>
          ({
            id: EventId.make(`event:${events++}`),
            occurredAt,
            ...event,
          }) as OrchestrationV2DomainEvent,
      ),
    });
  });

const openChat = (threadId: ThreadId = chat) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* write([
      {
        type: "thread.created",
        threadId,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project"),
          title: threadId,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ]);
  });

const messageEvent = (id: string, threadId: ThreadId, now: DateTime.Utc, scheduled: boolean) => ({
  type: "message.updated" as const,
  threadId,
  payload: {
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role: "user" as const,
    text: "Check the mail",
    attachments: [],
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: now,
    updatedAt: now,
    ...(scheduled ? { scheduledTaskId: taskId } : {}),
  },
});
const userWrites = Effect.gen(function* () {
  yield* TestClock.adjust("1 minute");
  yield* write([messageEvent(`typed:${events}`, chat, yield* DateTime.now, false)]);
  yield* TestClock.adjust("1 minute");
});

let runs = 0;
/** One run of the schedule, as the app stores it, and the check its end leaves in the outbox. */
const run = (
  options: {
    readonly reply?: string;
    readonly status?: OrchestrationV2Run["status"];
    readonly files?: number;
    readonly items?: ReadonlyArray<Record<string, unknown>>;
    readonly threadId?: ThreadId;
    readonly whileRunning?: Effect.Effect<unknown, never, Layer.Success<typeof memory>>;
  } = {},
) =>
  Effect.gen(function* () {
    const ordinal = ++runs;
    const threadId = options.threadId ?? chat;
    const runId = RunId.make(`run:${ordinal}`);
    yield* TestClock.adjust("20 minutes");
    const requestedAt = yield* DateTime.now;
    const message = messageEvent(`message:${ordinal}`, threadId, requestedAt, true);
    const checkpointId = (n: number) => CheckpointId.make(`checkpoint:${n}`);
    const payload: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: message.payload.id,
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt,
      startedAt: requestedAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* write([message, { type: "run.created", threadId, runId, payload }]);
    yield* TestClock.adjust("10 minutes");
    if (options.whileRunning) yield* options.whileRunning;
    const now = yield* DateTime.now;
    const item = (index: number, fields: Record<string, unknown>) =>
      ({
        id: TurnItemId.make(`item:${ordinal}:${index}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...fields,
      }) as OrchestrationV2TurnItem;
    const turnItems = [
      ...(options.items ?? [{ type: "command_execution", input: "mail list" }]),
      {
        type: "assistant_message",
        messageId: MessageId.make(`reply:${ordinal}`),
        text: options.reply ?? "Nothing new.",
        streaming: false,
      },
    ].map((fields, index) => item(index, fields));
    const checkpoint = (n: number, files: number) => ({
      type: "checkpoint.captured" as const,
      threadId,
      payload: {
        id: checkpointId(n),
        threadId,
        scopeId: CheckpointScopeId.make("scope"),
        runId: null,
        nodeId: NodeId.make("node"),
        parentCheckpointId: checkpointId(n - 1),
        ordinalWithinScope: n,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`refs/checkpoint/${n}`),
        status: "ready" as const,
        files: Array.from({ length: files }, (_, index) => ({
          path: `file-${index}`,
          kind: "modified",
          additions: 1,
          deletions: 0,
        })),
        capturedAt: now,
      },
    });
    yield* write([
      ...turnItems.map((payload) => ({
        type: "turn-item.updated" as const,
        threadId,
        runId,
        payload,
      })),
      checkpoint(ordinal - 1, 0),
      checkpoint(ordinal, options.files ?? 0),
      {
        type: "run.updated",
        threadId,
        runId,
        payload: {
          ...payload,
          status: options.status ?? "completed",
          completedAt: now,
          checkpointId: checkpointId(ordinal),
        },
      },
    ]);
    yield* runChecks;
    return runId;
  });

/** What the effect worker does with these rows. */
const runChecks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const quietRuns = yield* QuietRuns.QuietRuns;
  const pending = yield* sql<{ effect_id: string; thread_id: ThreadId; payload_json: string }>`
    SELECT effect_id, thread_id, payload_json FROM orchestration_v2_effect_outbox
    WHERE effect_type = 'scheduled-run.ended' AND status = 'pending'
  `;
  for (const row of pending) {
    const request = yield* decodeRequest(row.payload_json);
    yield* quietRuns.runEnded({ threadId: row.thread_id, ...request });
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = ${row.effect_id}`;
  }
});

const notices = (threadId: ThreadId = chat) =>
  Effect.gen(function* () {
    const { turnItems } = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
      threadId,
      ["turnItems"],
      { turnItemTypes: ["system_notice"] },
    );
    return turnItems.map((entry) => entry.id as string);
  });

/** The first run has no reply to repeat, so the fourth is the third that found nothing new. */
const threeQuietRuns = Effect.gen(function* () {
  yield* run();
  yield* run();
  yield* run();
  assert.isFalse(yield* asked);
  return yield* run();
});

it.effect("asks once after three quiet runs in a row, and the schedule goes on", () =>
  Effect.gen(function* () {
    yield* openChat();
    const saved = yield* saveSchedule();
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* run();
    yield* run({ reply: "Nothing new at 3:05 PM ET." });
    const before = (yield* store.getThreadShell(chat))!;
    yield* run({ reply: "Nothing new at 3:35 PM ET." });
    yield* run({ reply: "Nothing new at 4:05 PM ET." });
    assert.isFalse(yield* asked);
    const third = yield* run({ reply: "Nothing new at 4:35 PM ET." });
    const question = (yield* task).pauseQuestion;
    assert.deepEqual(question, { id: TurnItemId.make(`schedule-pause:${third}`) });
    assert.deepEqual(yield* notices(), [question!.id]);
    const { enabled, nextRunAt } = yield* task;
    assert.deepEqual({ enabled, nextRunAt }, { enabled: true, nextRunAt: saved.nextRunAt });

    // The line comes after the chat's last turn and is no new activity.
    const { turnItems } = yield* store.getThreadRecords(chat, ["turnItems"]);
    assert.equal(turnItems.toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id, question!.id);
    const after = (yield* store.getThreadShell(chat))!;
    assert.equal(after.latestRunId, third);
    assert.notEqual(after.latestRunId, before.latestRunId);
    assert.equal(
      DateTime.formatIso(after.updatedAt),
      DateTime.formatIso(turnItems.find((entry) => entry.runId === third)!.updatedAt),
    );

    yield* run({ reply: "Nothing new at 5:05 PM ET." });
    yield* run({ reply: "Nothing new at 5:35 PM ET." });
    assert.deepEqual((yield* task).pauseQuestion, question);
    assert.lengthOf(yield* notices(), 1);
  }).pipe(Effect.provide(memory)),
);

it.effect("runs without a reply count from the first", () =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule();
    yield* run({ reply: "" });
    yield* run({ reply: "" });
    assert.isFalse(yield* asked);
    yield* run({ reply: "" });
    assert.isTrue(yield* asked);
  }).pipe(Effect.provide(memory)),
);

it.effect("a run that failed or was stopped neither counts nor starts over", () =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule();
    yield* run();
    yield* run();
    yield* run();
    yield* run({ status: "failed" });
    yield* run({ status: "interrupted", files: 2 });
    yield* run({ status: "cancelled" });
    assert.isFalse(yield* asked);
    yield* run();
    assert.isTrue(yield* asked);
  }).pipe(Effect.provide(memory)),
);

it.effect.each([
  ["a run that changed a file", run({ files: 1 })],
  ["a run that said something new", run({ reply: "Three new mails from Ada." })],
  ["a run that asked", run({ reply: "Nothing new. Shall I go on?" })],
  [
    "a run that wrote to another chat",
    run({ items: [{ type: "dynamic_tool", toolName: "mcp__t3-code__t3_thread_send", input: {} }] }),
  ],
  ["the user writing in the chat", userWrites],
  ["the user writing while it runs", run({ whileRunning: Effect.orDie(userWrites) })],
  ["an edit", saveSchedule({ title: "Post" })],
] as const)("%s starts the count over", ([, reset]) =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule();
    yield* run();
    yield* run();
    yield* run();
    yield* reset;
    // Two short of the count, whatever the reset did to the reply to repeat.
    yield* run();
    yield* run();
    assert.isFalse(yield* asked);
    yield* run();
    yield* run();
    assert.isTrue(yield* asked);
  }).pipe(Effect.provide(memory)),
);

it.effect("takes an open question back once a run finds something, and may ask again", () =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule();
    yield* threeQuietRuns;
    assert.isTrue(yield* asked);
    yield* run({ files: 1 });
    assert.isFalse(yield* asked);
    yield* run();
    yield* run();
    yield* run();
    assert.isTrue(yield* asked);
    assert.lengthOf(yield* notices(), 2);
  }).pipe(Effect.provide(memory)),
);

it.effect("a run already going when the schedule is edited says nothing about the new one", () =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule();
    yield* run({ reply: "" });
    yield* run({
      reply: "",
      whileRunning: Effect.orDie(saveSchedule({ prompt: "Check the post" })),
    });
    yield* run({ reply: "" });
    yield* run({ reply: "" });
    assert.isFalse(yield* asked);
    yield* run({ reply: "" });
    assert.isTrue(yield* asked);
  }).pipe(Effect.provide(memory)),
);

it.effect.each([
  { type: "interval", everyMs: 86_400_000 },
  { type: "fixed_time", timeOfDay: "09:00" },
  { type: "webhook" },
])("never asks about $type schedules that are not frequent", (schedule) =>
  Effect.gen(function* () {
    yield* openChat();
    yield* saveSchedule({ schedule });
    for (let n = 0; n < 5; n += 1) yield* run({ reply: "" });
    assert.isFalse(yield* asked);
    assert.isEmpty(yield* notices());
  }).pipe(Effect.provide(memory)),
);

it.effect("a schedule that starts a chat per run is asked about without a line in the chat", () =>
  Effect.gen(function* () {
    yield* saveSchedule({ threadId: null });
    let last = chat;
    for (let n = 0; n < 4; n += 1) {
      last = ThreadId.make(`chat:${n}`);
      yield* openChat(last);
      yield* run({ threadId: last });
    }
    assert.isTrue(yield* asked);
    assert.isEmpty(yield* notices(last));
  }).pipe(Effect.provide(memory)),
);

it.effect("Pause turns the schedule off like the switch, and Resume starts over", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* openChat();
    yield* saveSchedule();
    yield* threeQuietRuns;
    const question = (yield* task).pauseQuestion!;
    const { task: paused } = yield* service.setEnabled({
      id: taskId,
      enabled: false,
      pauseQuestionId: question.id,
    });
    assert.deepEqual(
      [paused.enabled, paused.nextRunAt, paused.pauseQuestion],
      [false, null, question],
    );
    const { task: resumed } = yield* service.setEnabled({ id: taskId, enabled: true });
    assert.isTrue(resumed.enabled);
    assert.isNotNull(resumed.nextRunAt);
    assert.isUndefined(resumed.pauseQuestion);
    yield* threeQuietRuns;
    assert.isTrue(yield* asked);
  }).pipe(Effect.provide(memory)),
);

it.effect("Keep running is never asked again until an edit, not even after a pause", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* openChat();
    yield* saveSchedule();
    yield* threeQuietRuns;
    const { id } = (yield* task).pauseQuestion!;
    const kept = { id, keepsRunning: true };
    const answer = { id: taskId, enabled: true, pauseQuestionId: id };
    assert.deepEqual((yield* service.setEnabled(answer)).task.pauseQuestion, kept);
    for (let n = 0; n < 5; n += 1) yield* run();
    yield* service.setEnabled({ id: taskId, enabled: false });
    yield* service.setEnabled({ id: taskId, enabled: true });
    for (let n = 0; n < 5; n += 1) yield* run();
    const now = yield* task;
    assert.deepEqual([now.enabled, now.pauseQuestion], [true, kept]);
    assert.lengthOf(yield* notices(), 1);

    yield* saveSchedule({ prompt: "Check the post" });
    assert.isFalse(yield* asked);
    yield* threeQuietRuns;
    assert.lengthOf(yield* notices(), 2);
  }).pipe(Effect.provide(memory)),
);

it.effect.each([
  [false, true],
  [true, false],
] as const)("the first of two answers stands (pause %s first)", ([first, second]) =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* openChat();
    yield* saveSchedule();
    yield* threeQuietRuns;
    const { id: pauseQuestionId } = (yield* task).pauseQuestion!;
    const answers = yield* Effect.all(
      [first, second].map((enabled) =>
        service.setEnabled({ id: taskId, enabled, pauseQuestionId }),
      ),
      { concurrency: "unbounded" },
    );
    const now = yield* task;
    // One of the two happened, whole, and both windows were told which.
    assert.equal(now.enabled, now.pauseQuestion?.keepsRunning === true);
    for (const later of [first, second, second, first])
      yield* service.setEnabled({ id: taskId, enabled: later, pauseQuestionId });
    const after = yield* task;
    assert.deepEqual([after.enabled, after.pauseQuestion], [now.enabled, now.pauseQuestion]);
    assert.isTrue(answers.some(({ task }) => task.enabled === now.enabled));
  }).pipe(Effect.provide(memory)),
);

it.effect("a late answer to a question that was taken back", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* openChat();
    yield* saveSchedule();
    yield* threeQuietRuns;
    const { id: pauseQuestionId } = (yield* task).pauseQuestion!;
    yield* saveSchedule({ prompt: "Check the post" });
    yield* service.setEnabled({ id: taskId, enabled: true, pauseQuestionId });
    assert.isUndefined((yield* task).pauseQuestion);
    yield* service.setEnabled({ id: taskId, enabled: false, pauseQuestionId });
    assert.isFalse((yield* task).enabled);
  }).pipe(Effect.provide(memory)),
);

it.effect("tells open windows, and a repeated check changes nothing", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* openChat();
    yield* saveSchedule();
    yield* run();
    yield* run();
    yield* run();
    const seen = yield* service.subscribeList().pipe(
      Stream.map(({ tasks }) => tasks[0]?.pauseQuestion),
      Stream.filter((question) => question !== undefined),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );
    const runId = yield* run();
    const question = (yield* task).pauseQuestion;
    assert.deepEqual([...(yield* Fiber.join(seen))], [question]);
    const quietRuns = yield* QuietRuns.QuietRuns;
    yield* quietRuns.runEnded({ threadId: chat, runId, taskId });
    assert.deepEqual((yield* task).pauseQuestion, question);
    assert.lengthOf(yield* notices(), 1);
  }).pipe(Effect.provide(memory)),
);

it.effect("the count, the question and the answer survive restarts", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const boot = <A, E>(work: Effect.Effect<A, E, Layer.Success<typeof memory>>) =>
      work.pipe(
        Effect.provide(
          server(
            SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      );
    yield* boot(
      Effect.gen(function* () {
        yield* openChat();
        yield* saveSchedule();
        yield* run();
        yield* run();
        yield* run();
      }),
    );
    yield* boot(run());
    const question = yield* boot(Effect.map(task, (entry) => entry.pauseQuestion));
    assert.isDefined(question);
    yield* boot(
      Effect.flatMap(ScheduledTaskService.ScheduledTaskService, (service) =>
        service.setEnabled({ id: taskId, enabled: true, pauseQuestionId: question!.id }),
      ),
    );
    yield* boot(
      Effect.gen(function* () {
        for (let n = 0; n < 4; n += 1) yield* run();
        assert.deepEqual((yield* task).pauseQuestion, { ...question!, keepsRunning: true });
        assert.deepEqual(yield* notices(), [question!.id]);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
