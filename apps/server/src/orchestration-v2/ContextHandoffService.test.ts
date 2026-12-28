import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  OrchestrationV2TurnItem,
  EventId,
  ProjectId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../config.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { historicalMessage, selectHistory } from "@t3tools/provider-core/server/handoffBudget";

const layerTest = ContextHandoffService.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-context-handoff-" })),
  Layer.provide(IdAllocator.layer),
  Layer.provide(NodeServices.layer),
);

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it("keeps typed instructions ahead of scheduled and agent prompts in a tight handoff", () => {
  const prompt = (ordinal: number, text: string) => {
    const item = importedItem({ role: "user", id: String(ordinal), text, ordinal });
    if (item.type !== "user_message") throw new Error("Expected a user message");
    return item;
  };
  const messages = [
    {
      ...prompt(1, "Run checks and summarize the results of the nightly build."),
      createdBy: "agent" as const,
    },
    prompt(2, "Keep the original."),
    prompt(3, "Work on a copy."),
    {
      ...prompt(4, "Repeat checks and report any errors since the previous nightly build."),
      scheduledTaskId: ScheduledTaskId.make("check"),
    },
  ].map((item) => historicalMessage(item)!);
  const result = selectHistory({ messages, coverage: "History", budget: 1050 });
  assert.deepEqual(
    result.messages.map((item) => item.text),
    ["Keep the original.", "Work on a copy."],
  );
});

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("leaves withdrawn replies out of fork summaries and history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareForkDelta({
        sourceThreadId: ThreadId.make("thread:legacy-context"),
        targetThreadId: ThreadId.make("thread:target"),
        targetRunId: RunId.make("run:next"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("provider-thread:next"),
        fromProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        deltaItems: [
          {
            ...importedItem({ role: "assistant", id: "first", text: "", ordinal: 1 }),
            status: "cancelled",
          },
          importedItem({ role: "assistant", id: "final", text: "Done.", ordinal: 2 }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });
      assert.equal(handoff.summaryText.split("Fork delta:\n")[1], "- Assistant: Done.");
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["Done."],
      );
    }),
  );

  it.effect("tells the next provider where pasted text is saved", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const item = importedItem({
        role: "user",
        id: "paste",
        text: "Why?",
        ordinal: 1,
      }) as Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:next"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("provider-thread:next"),
        fromProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary",
        items: [
          {
            ...item,
            attachments: [
              {
                type: "file",
                id: "thread-legacy-context-00000000-0000-4000-8000-000000000001",
                name: "pasted-text.txt",
                mimeType: "text/plain",
                sizeBytes: 12,
                source: { _tag: "pasted-text" },
              },
            ],
          },
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      const saved = `${attachmentsDir}/thread-legacy-context-00000000-0000-4000-8000-000000000001.txt`;
      assert.include(handoff.summaryText, saved);
      assert.include(JSON.stringify(handoff.history?.messages), saved);
    }),
  );

  it.effect("tells the next provider where pictures, files and pasted text are saved", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const file = (number: number) =>
        `thread-legacy-context-00000000-0000-4000-8000-00000000000${number}`;
      const item: OrchestrationV2TurnItem = {
        ...(importedItem({
          role: "user",
          id: "attached",
          text: "Make it look like this.",
          ordinal: 1,
        }) as Extract<OrchestrationV2TurnItem, { type: "user_message" }>),
        attachments: [
          {
            type: "image",
            id: file(1),
            name: "sketch.png",
            mimeType: "image/png",
            sizeBytes: 12,
            source: {
              kind: "snap-shot",
              capturedAt: "2026-01-01T00:00:00.000Z",
              appName: "Notes",
              windowTitle: "Sketch",
              accessibleText: "everything in that window",
            },
          },
          {
            type: "file",
            id: file(2),
            name: "plan.pdf",
            mimeType: "application/pdf",
            sizeBytes: 9,
          },
          {
            type: "file",
            id: file(3),
            name: "pasted-text.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
            source: { _tag: "pasted-text" },
          },
        ],
      };
      const target = {
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:next"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:next"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [item],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      };
      // Another model takes over, and a chat that restarts from its messages after a move.
      for (const handoff of [
        yield* service.prepareProviderHandoff({
          ...target,
          transferId: null,
          fromProviderThreadIds: [],
          fromProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
        }),
        yield* service.prepareLegacyImport(target),
      ])
        for (const told of [handoff.summaryText, handoff.history!.messages[0]!.text]) {
          assert.include(
            told,
            `[Attached image "sketch.png" is saved at: ${attachmentsDir}/${file(1)}.png]`,
          );
          assert.include(told, `${attachmentsDir}/${file(2)}.pdf`);
          assert.include(told, `${attachmentsDir}/${file(3)}.txt`);
          assert.notInclude(told, "everything in that window");
        }
    }),
  );

  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
      const providerMessage = ContextHandoffService.providerMessageWithContextHandoff({
        handoff,
        userText: "Continue from there.",
      });
      assert.include(providerMessage, handoff.summaryText);
      assert.include(providerMessage, "User message:\nContinue from there.");
    }),
  );

  it.effect("preserves role attribution when truncating imported history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "long",
            text: `${"x".repeat(35_000)} retained final words`,
            ordinal: 1,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... retained final words");
      assert.notMatch(handoff.summaryText, /\n+x+ retained final words/);
    }),
  );

  it.effect("retains the newest oversized import even when it has no whitespace", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "assistant",
            id: "older",
            text: "older message",
            ordinal: 1,
          }),
          importedItem({
            role: "user",
            id: "long-single-token",
            // Larger than the largest handoff, which is what a stored selection is made at.
            text: `${"🧪".repeat(60_000)}LATEST_SINGLE_TOKEN`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      // The history carries it shortened, ending intact, instead of dropping it whole.
      const carried = handoff.history?.messages.find(
        (message) => message.itemId === TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isTrue(carried?.shortened);
      assert.isTrue(carried!.text.endsWith("LATEST_SINGLE_TOKEN"));
      assert.notMatch(
        carried!.text,
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
      );
      assert.notInclude(
        handoff.history?.omittedItemIds ?? [],
        TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... ");
      assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
      assert.notInclude(handoff.summaryText, "\ufffd");
    }),
  );
});

const encodeItems = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(OrchestrationV2TurnItem)),
);
const storedLayer = Layer.merge(
  layerTest,
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);
it.layer(storedLayer)("switching providers with stored history", (it) => {
  it.effect("keeps the same handoff without reading the bodies of old commands", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:legacy-context");
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
      const provider = ProviderInstanceId.make("codex");
      const runId = RunId.make("run:history");
      yield* store.apply({
        id: EventId.make("event:history"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make("project:history"),
          title: "History",
          providerInstanceId: provider,
          modelSelection: { instanceId: provider, model: "test" },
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
      });
      const items = Array.from({ length: 1800 }, (_, index) => {
        const source = importedItem({
          role: index % 83 === 0 ? "user" : "assistant",
          id: String(index),
          text: "Review the changes " + index,
          ordinal: index,
        });
        if (source.type !== "user_message" && source.type !== "assistant_message")
          throw new Error("Expected a message");
        const item = { ...source, runId };
        if (source.type === "user_message" && (index === 0 || index > 1700))
          return { ...item, scheduledTaskId: ScheduledTaskId.make("scan") };
        if (index % 83 === 0 || index % 103 === 0) return item;
        if (index % 31 === 0)
          return {
            ...item,
            type: "file_change" as const,
            fileName: "file" + index + ".ts",
            additions: 1,
            deletions: 0,
            diffStr: "+line",
          };
        return {
          ...item,
          type: "command_execution" as const,
          input: "build " + index,
          output: "working\n".repeat(60),
          exitCode: 0,
        };
      });
      const encoded = yield* encodeItems(items);
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (thread_id, run_id, turn_item_id, ordinal, type, status, updated_at, payload_json)
        SELECT ${threadId}, ${runId}, json_extract(value,'$.id'), json_extract(value,'$.ordinal'),
          json_extract(value,'$.type'), 'completed', 'now', value FROM json_each(${encoded})`;
      const target = {
        threadId,
        targetRunId: RunId.make("run:next"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("provider-thread:next"),
        fromProviderInstanceId: provider,
        toProviderInstanceId: ProviderInstanceId.make("other"),
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary" as const,
        createdAt: now,
      };
      const complete = yield* ContextHandoffService.readHandoffHistory(
        store.getThreadRecords,
        threadId,
        [runId],
        true,
      );
      const before = yield* service.prepareProviderHandoff({ ...target, items: complete });
      const omitted = before.history!.omittedItemIds!;
      assert.isAbove(omitted.length, 500);
      // A record outside the budget still contributes its id. Reading its body would fail.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
        WHERE turn_item_id = ${omitted.find((id) => complete.some((item) => item.type === "command_execution" && item.id === id))!}`;
      const history = yield* ContextHandoffService.readProviderSwitchHistory(
        store,
        threadId,
        [runId],
        true,
        [],
      );
      const after = yield* service.prepareProviderHandoff({ ...target, items: history });
      assert.equal(after.summaryText, before.summaryText);
      assert.deepStrictEqual(after.history, before.history);
    }),
  );
});
