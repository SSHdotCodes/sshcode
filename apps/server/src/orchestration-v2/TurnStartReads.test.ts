import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
  NodeId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { createAttachmentId } from "../attachmentStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["sqlite", "memory"] as const)(
  "loads startup state without obsolete transcript payloads in %s",
  (storage) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-reads");
      const runId = RunId.make("run:completion-reads");
      const messageId = MessageId.make("message:completion-reads");
      const instanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:completion-reads"),
        title: "Completion controls",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: NodeId.make("startup:root"),
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const putThread = (value: OrchestrationV2AppThread) =>
        store.apply({
          id: EventId.make(`event:thread:${value.id}`),
          type: "thread.created",
          threadId: value.id,
          occurredAt: now,
          payload: value,
        });
      const putRun = (value: OrchestrationV2Run) =>
        store.apply({
          id: EventId.make(`event:run:${value.id}:${value.status}`),
          type: "run.updated",
          threadId,
          runId: value.id,
          occurredAt: now,
          payload: value,
        });
      yield* putThread(thread);
      yield* putRun(run);
      const scopeId = CheckpointScopeId.make("startup:shared-scope");
      yield* store.apply({
        id: EventId.make("startup:root-event"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: run.rootNodeId!,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: run.rootNodeId!,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: null,
          completedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("startup:scope-event"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:old"),
          nodeId: NodeId.make("startup:earlier-root"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      const message = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
        delegatedCompletion: { parentRunId: RunId.make("parent-run"), generation: 1, taskIds: [] },
      };
      yield* store.apply({
        id: EventId.make("event:input"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: message,
      });
      const oldRunId = RunId.make("run:old");
      yield* putRun({ ...run, id: oldRunId, ordinal: 1, status: "completed" });
      const item = {
        id: TurnItemId.make("item:history"),
        threadId,
        runId: oldRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: "old command",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution" as const,
        input: "echo history",
        output: "historical result",
      };
      yield* store.apply({
        id: EventId.make("item-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: item,
      });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('obsolete-history', ${threadId}, NULL, NULL, 'assistant', 0,
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            type, status, ordinal, updated_at, payload_json)
          VALUES ('obsolete-tool', ${threadId}, ${oldRunId}, NULL, NULL, NULL,
            'tool_call', 'completed', 2, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
      }
      const selected = yield* store.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [runId],
        messageIds: [messageId],
      });
      assert.deepEqual(Object.keys(selected).sort(), ["messages", "runs", "thread"]);
      assert.deepEqual(
        selected.runs.map((r) => r.id),
        [runId],
      );
      assert.deepEqual(
        selected.messages.map((m) => m.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: oldRunId,
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: runId,
        })).turnItems,
        [],
      );
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId), storage === "sqlite" ? 3 : 2);
      assert.equal(yield* store.getMessageCount(threadId), storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [runId],
        })).messages.map((message) => message.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageRunIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunIds: [oldRunId],
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [] })).turnItems,
        [],
      );
      assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), []);
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_object('text', ${"x".repeat(512_000)}, 'attachments', json_array(json_object('id', 'attachment:old'))) WHERE message_id = 'obsolete-history'`;
        assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), ["attachment:old"]);
        // A file the user added to a live question's answer is on the card only.
        const answerFile = createAttachmentId(threadId)!;
        const card = JSON.stringify({
          type: "user_input_request",
          questions: [{ id: "q1", question: "Which logo?" }],
          questionAnswer: {
            requestId: "request:logo",
            answers: { q1: "This one" },
            attachmentsByQuestionId: { q1: [{ id: answerFile, type: "image" }] },
          },
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('answered-card', ${threadId}, ${runId}, 0, 'user_input_request', 'completed', '2026-01-01', ${card})
        `;
        assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), [
          "attachment:old",
          answerFile,
        ]);
        // Outputs that only quote the marker can be huge, so they are read in parts.
        const pages = [0, 1, 2].map(() => createAttachmentId(threadId)!);
        for (const [index, attachmentId] of pages.entries()) {
          const output = {
            htmlRender: { attachmentId, title: "Page", height: 200 },
            quoted: "x".repeat(5_000_000),
          };
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items
              (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
            VALUES (${`page-${index}`}, ${threadId}, ${runId}, 0, 'dynamic_tool', 'completed', '2026-01-01',
              ${JSON.stringify({ type: "dynamic_tool", toolName: "html_render", output })})
          `;
        }
        assert.sameMembers(
          [...(yield* store.getThreadAttachmentIds(threadId))],
          ["attachment:old", ...pages, answerFile],
        );
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'answered-card'`;
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'page-%'`;
      }
      const page = yield* store.getTimelinePage(threadId, { view: "activity", limit: 1 });
      assert.deepEqual(
        page.items.map((row) => row.item),
        [item],
      );
      assert.equal(page.hasMore, storage === "sqlite");
      assert.equal(page.totalItems, storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getTimelinePage(threadId, { view: "messages", limit: 1 })).items,
        [],
      );
      const context = yield* store.getTurnStartContext(threadId, runId);
      assert.equal(context.thread.id, threadId);
      assert.deepEqual(
        context.checkpointScopes.map((scope) => scope.id),
        [scopeId],
      );
      assert.equal(context.messages.find((m) => m.id === messageId)?.text, "Continue");
      assert.isTrue(context.hasConversation);
      assert.deepEqual(context.turnItems, []);
      assert.deepEqual(yield* store.getRunAttemptState(threadId, runId), {
        status: run.status,
        activeAttemptId: run.activeAttemptId,
      });
      const replacement = RunAttemptId.make("replacement-attempt");
      yield* putRun({ ...run, activeAttemptId: replacement, status: "running" });
      assert.deepEqual(yield* store.getRunAttemptState(threadId, runId), {
        status: "running",
        activeAttemptId: replacement,
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:current");
      yield* putRun({ ...run, providerThreadId });
      const handoff = {
        id: ContextHandoffId.make("handoff:current"),
        threadId,
        targetRunId: oldRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: providerThreadId,
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary" as const,
        status: "ready" as const,
        summaryMessageId: null,
        summaryText: "context",
        createdByProviderInstanceId: null,
        createdAt: now,
        updatedAt: now,
      };
      const transfer = {
        id: ContextTransferId.make("transfer:current"),
        type: "fork" as const,
        sourceThreadId: threadId,
        targetThreadId: threadId,
        sourcePoint: { threadId },
        basePoint: null,
        sourceProviderInstanceId: null,
        targetProviderInstanceId: null,
        targetRunId: runId,
        status: "pending" as const,
        resolution: null,
        createdBy: "system" as const,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      };
      for (const value of [
        handoff,
        {
          ...handoff,
          id: ContextHandoffId.make("handoff:target"),
          targetRunId: runId,
          toProviderThreadId: ProviderThreadId.make("other"),
        },
        {
          ...handoff,
          id: ContextHandoffId.make("handoff:other"),
          toProviderThreadId: ProviderThreadId.make("other"),
        },
      ]) {
        yield* store.apply({
          id: EventId.make(`event:${value.id}`),
          type: "context-handoff.updated",
          threadId,
          occurredAt: now,
          payload: value,
        });
      }
      for (const value of [
        transfer,
        { ...transfer, id: ContextTransferId.make("transfer:old"), targetRunId: oldRunId },
        {
          ...transfer,
          id: ContextTransferId.make("transfer:resolved"),
          status: "consumed" as const,
        },
        {
          ...transfer,
          id: ContextTransferId.make("transfer:other-type"),
          type: "subagent_result" as const,
        },
      ]) {
        yield* store.apply({
          id: EventId.make(`event:${value.id}`),
          type: "context-transfer.created",
          threadId,
          occurredAt: now,
          payload: value,
        });
      }
      const relevant = yield* store.getTurnStartContext(threadId, runId);
      assert.deepEqual(
        relevant.contextHandoffs.map((value) => value.id),
        [handoff.id, ContextHandoffId.make("handoff:target")],
      );
      assert.deepEqual(
        relevant.contextTransfers.map((value) => value.id),
        [transfer.id],
      );
      assert.deepEqual(yield* store.getTurnStartHistory(threadId), [item]);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [oldRunId]), [item]);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), []);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
      assert.equal(yield* store.sumTurnStartHistory(threadId, (items) => items.length, 10), 1);
      // Pairing depends on IDs, not payload decoding or item status.
      const resultId = TurnItemId.make("interrupt-result");
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, resultId, item.id));
      assert.isFalse(
        yield* store.hasUnpairedRunInterruptRequest(
          ThreadId.make("other-thread"),
          item.id,
          resultId,
        ),
      );
      yield* store.apply({
        id: EventId.make("interrupt-result-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId },
      });
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        const original = yield* sql<{ payload_json: string }>`SELECT payload_json
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = 'invalid JSON' WHERE turn_item_id = ${item.id}`;
        assert.isTrue(
          yield* store.hasUnpairedRunInterruptRequest(
            threadId,
            item.id,
            TurnItemId.make("absent-result"),
          ),
        );
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${original[0]!.payload_json} WHERE turn_item_id = ${item.id}`;
      }
      for (const text of ["/compact", " \t/COMPACT\n", "\u00a0/compact\u3000"]) {
        yield* store.apply({
          id: EventId.make("compact-input"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...message, text },
        });
        assert.isFalse((yield* store.getTurnStartContext(threadId, runId)).hasConversation);
      }
      // The current input is /compact. Only the other run has ordinary conversation.
      yield* store.apply({
        id: EventId.make("history-message"),
        type: "message.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...message,
          id: MessageId.make("history-message"),
          runId: oldRunId,
          text: "First request",
        },
      });
      for (const [status, hasConversation] of [
        ["completed", true],
        ["rolled_back", false],
        ["cancelled", false],
        ["queued", false],
      ] as const) {
        yield* putRun({ ...run, id: oldRunId, ordinal: 1, status });
        assert.equal(
          (yield* store.getTurnStartContext(threadId, runId)).hasConversation,
          hasConversation,
        );
      }
      const marker = {
        ...message,
        id: MessageId.make("old-compact"),
        runId: oldRunId,
        text: "\t/COMPACT\n",
      };
      yield* store.apply({
        id: EventId.make("old-compact-input"),
        type: "message.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: marker,
      });
      assert.include(
        (yield* store.getTurnStartContext(threadId, runId)).messages.map((m) => m.id),
        marker.id,
      );
      // Late messages route to finished local subagents by id alone; a payload loads only when its
      // result still has to reach this turn.
      const task: OrchestrationV2Subagent = {
        id: NodeId.make("task:finished"),
        threadId,
        runId: oldRunId,
        parentNodeId: NodeId.make("startup:earlier-root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerThreadId: ProviderThreadId.make("task:finished:provider"),
        childThreadId: ThreadId.make("task:finished:chat"),
        nativeTaskRef: null,
        prompt: "Look into it",
        title: "Look into it",
        model: "test",
        status: "completed",
        result: "Done",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      for (const value of [
        task,
        { ...task, id: NodeId.make("task:failed"), status: "failed" as const },
        { ...task, id: NodeId.make("task:running"), status: "running" as const },
        {
          ...task,
          id: NodeId.make("task:remote"),
          remote: { environmentId: EnvironmentId.make("other-computer") },
        },
      ]) {
        yield* store.apply({
          id: EventId.make(`event:${value.id}`),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: value,
        });
      }
      const routed = yield* store.getTurnStartContext(threadId, runId);
      assert.deepEqual(routed.relatedThreadIds, [ThreadId.make("task:finished:chat")]);
      assert.deepEqual(routed.relatedProviderThreadIds, [
        ProviderThreadId.make("task:finished:provider"),
      ]);
      if (storage === "sqlite") assert.deepEqual(routed.subagents, []);
      const other = ThreadId.make("other");
      yield* putThread({ ...thread, id: other });
      assert.isUndefined(yield* store.getRunAttemptState(other, runId));
      assert.instanceOf(
        yield* store.getRunAttemptState(ThreadId.make("missing"), runId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
      assert.deepEqual((yield* store.getTurnStartContext(other, runId)).messages, []);
      assert.deepEqual(yield* store.getTurnStartHistory(other, [oldRunId]), []);
      assert.isFalse((yield* store.getTurnStartContext(other, runId)).hasConversation);
      assert.instanceOf(
        yield* store.getTurnStartContext(ThreadId.make("missing"), runId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
    }).pipe(
      Effect.provide(
        storage === "sqlite"
          ? layerDatabase
          : Layer.merge(SqlitePersistence.layerMemory, ProjectionStore.layerMemory),
      ),
    ),
);
