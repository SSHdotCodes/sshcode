import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

import type { MonitorEvent } from "../monitors/MonitorService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as LeadTrace from "../orchestration-v2/testkit/LeadTrace.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

it.live("t3_thread_send steers once even with an unreadable old provider turn", () =>
  Effect.gen(function* () {
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const threadId = ThreadId.make("lead");
    const started = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const received = yield* Deferred.make<void>();
    const inputs: LeadTrace.LeadInput[] = [];
    const database = Sqlite.layerMemory.pipe(Layer.orDie);
    const runtime = LeadTrace.traceRuntime({
      name: "send-history",
      cwd,
      leadThreadId: threadId,
      monitorEvents: yield* Queue.unbounded<MonitorEvent>(),
      database,
      onInput: (input) => inputs.push(input),
      onSteer: () => Deferred.succeed(received, undefined).pipe(Effect.asVoid),
      script: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(done)),
          Effect.as({ reply: "Done" }),
        ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      yield* LeadTrace.createScriptedThread(threadId, "Lead", cwd);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start"),
        threadId,
        messageId: MessageId.make("first"),
        text: "Begin",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      yield* Deferred.await(started);
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
        VALUES ('old', ${threadId}, 'old', 'old', 1, 'completed', '{}')`;
      const send = LeadTrace.callTool(threadId, "t3_thread_send", {
        threadId,
        message: "One more thing",
        clientRequestId: "same-send",
      });
      const result = yield* send;
      assert.isFalse(result.isError, result.text);
      yield* Deferred.await(received);
      const replay = yield* send;
      assert.isFalse(replay.isError, replay.text);
      assert.deepEqual(
        inputs.map(({ kind }) => kind),
        ["turn", "steer"],
      );
    }).pipe(
      Effect.ensuring(Deferred.succeed(done, undefined)),
      Effect.provide(Layer.merge(runtime, database)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
