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

it.live(
  "real SQLite + fake model: reused clientRequestId never sends twice, never leaks across threads, and survives restart",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const leadId = ThreadId.make("lead-real");
      const otherId = ThreadId.make("other-real");
      const started = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const steered = yield* Deferred.make<void>();
      const inputs: LeadTrace.LeadInput[] = [];
      const seenThreads: ThreadId[] = [];
      const dbPath = `${cwd}/state.sqlite`;
      const makeRuntime = (monitorEvents: Queue.Queue<MonitorEvent>) => {
        const database = Sqlite.layerFromPath(dbPath).pipe(
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        );
        const runtime = LeadTrace.traceRuntime({
          name: "send-real",
          cwd,
          leadThreadId: leadId,
          monitorEvents,
          database,
          onInput: (input) => inputs.push(input),
          onSteer: () => Deferred.succeed(steered, undefined).pipe(Effect.asVoid),
          script: (input) => {
            seenThreads.push(input.threadId);
            return input.threadId === leadId && input.text === "Begin"
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(done)),
                  Effect.as({ reply: "Lead done" }),
                )
              : Effect.succeed({ reply: "Ok" });
          },
        });
        return Layer.merge(runtime, database);
      };

      // Phase 1: send with clientRequestId "k1", then reuse with different words & on another thread.
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* LeadTrace.createScriptedThread(leadId, "Lead", cwd);
        yield* LeadTrace.createScriptedThread(otherId, "Other", cwd);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-real"),
          threadId: leadId,
          messageId: MessageId.make("first-real"),
          text: "Begin",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);

        const first = yield* LeadTrace.callTool(leadId, "t3_thread_send", {
          threadId: leadId,
          message: "Original update",
          clientRequestId: "k1",
        });
        assert.isFalse(first.isError, first.text);
        yield* Deferred.await(steered);

        // Same key, different words on same thread -> refused.
        const diffWords = yield* LeadTrace.callTool(leadId, "t3_thread_send", {
          threadId: leadId,
          message: "Different update",
          clientRequestId: "k1",
        });
        assert.isTrue(diffWords.isError);
        assert.notInclude(diffWords.text, "Send accepted");

        // Same key on another thread -> refused, never delivered to otherId.
        const otherTarget = yield* LeadTrace.callTool(leadId, "t3_thread_send", {
          threadId: otherId,
          message: "Wrong target",
          clientRequestId: "k1",
        });
        assert.isTrue(otherTarget.isError);
        assert.notInclude(otherTarget.text, "Send accepted");

        // Corrupt the projection message row so confirmation read fails on a reused key with different words.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${leadId}`;
        const corruptedDiff = yield* LeadTrace.callTool(leadId, "t3_thread_send", {
          threadId: leadId,
          message: "Should never claim accepted",
          clientRequestId: "k1",
        });
        assert.isTrue(corruptedDiff.isError);
        assert.notInclude(corruptedDiff.text, "Send accepted");

        yield* Deferred.succeed(done, undefined);
      }).pipe(
        Effect.ensuring(Deferred.succeed(done, undefined)),
        Effect.provide(makeRuntime(yield* Queue.unbounded<MonitorEvent>())),
      );

      // Phase 2: fresh server instance over the same SQLite DB ("after restart").
      const steersBeforeRestart = inputs.filter((i) => i.kind === "steer").length;
      yield* Effect.gen(function* () {
        const afterRestartOther = yield* LeadTrace.callTool(leadId, "t3_thread_send", {
          threadId: otherId,
          message: "After restart wrong target",
          clientRequestId: "k1",
        });
        assert.isTrue(afterRestartOther.isError);
        assert.notInclude(afterRestartOther.text, "Send accepted");
      }).pipe(Effect.provide(makeRuntime(yield* Queue.unbounded<MonitorEvent>())));

      assert.equal(inputs.filter((i) => i.kind === "steer").length, steersBeforeRestart);
      assert.isFalse(seenThreads.includes(otherId));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
