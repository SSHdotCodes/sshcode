import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const chat = ThreadId.make("mail-chat");
const taskId = ScheduledTaskId.make("task:mail");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const prompt = "Check the mail";

it.live("real runs end in one notice, and the agent's prompt stays as it was", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("quiet-runs");
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
      Layer.provide(NodeServices.layer),
    );
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeTestAdapter({
      driver: ProviderDriverKind.make("codex"),
      instanceId: selection.instanceId,
      capabilities: CodexProviderCapabilitiesV2,
      modelSelection: selection,
      capturedTurns,
      responseByRunOrdinal: Object.fromEntries(
        [1, 2, 3, 4, 5].map((n) => [n, `Nothing new at ${n}:05 PM.`]),
      ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId: chat,
        title: "Mail",
        projectId: ProjectId.make("project"),
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        branch: null,
        worktreePath: cwd,
      });
      yield* sql`INSERT INTO scheduled_tasks
        (task_id,title,prompt,enabled,schedule_json,project_id,thread_id,workspace_strategy_json,
         model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,
         updated_at,last_run_status,run_count)
        VALUES (${taskId},'Mail',${prompt},1,'{"type":"interval","everyMs":1800000}','project',
         ${chat},'{"type":"root"}','{}','full-access','default','user','web','2026-12-24T08:00:00.000Z',
         '2026-12-24T08:00:00.000Z','succeeded',0)`;

      const runSchedule = (n: number) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${n}`),
            threadId: chat,
            messageId: MessageId.make(`send:${n}`),
            scheduledTaskId: taskId,
            text: prompt,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(
            Effect.andThen(
              orchestrator
                .streamStoredEventsFrom({
                  threadId: chat,
                  eventType: "run.updated",
                  afterSequence: 0,
                })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" &&
                      event.payload.ordinal === n &&
                      event.payload.status === "completed",
                  ),
                  Stream.take(1),
                  Stream.runDrain,
                ),
            ),
          );
      for (const n of [1, 2, 3, 4]) yield* runSchedule(n);
      const notice = yield* orchestrator
        .streamStoredEventsFrom({
          threadId: chat,
          eventType: "turn-item.updated",
          afterSequence: 0,
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "turn-item.updated" && event.payload.type === "system_notice",
          ),
          Stream.runHead,
        );
      yield* runSchedule(5);

      const { runs, turnItems, checkpoints } = yield* orchestrator.getThreadProjection(chat);
      assert.deepEqual(
        checkpoints.filter(({ runId }) => runId !== null).map(({ status }) => status),
        ["ready", "ready", "ready", "ready", "ready"],
      );
      assert.deepEqual(
        turnItems.flatMap((item) =>
          item.type === "system_notice" ? [[item.id, item.message]] : [],
        ),
        [[`schedule-pause:${runs[3]!.id}`, "Found nothing new 3 times in a row"]],
      );
      assert.isTrue(notice._tag === "Some" && notice.value.event.cleanup === true);
      assert.deepEqual(
        (yield* Ref.get(capturedTurns)).map(({ text }) => text),
        [prompt, prompt, prompt, prompt, prompt],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "quiet-runs", runtimePolicyOverride: { cwd } },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: database, runEffectWorker: true },
        ).pipe(Layer.provideMerge(database)),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
