import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import {
  handoffMessage,
  historicalMessage,
  renderHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import { expandDebugCommand } from "@t3tools/shared/debugCommand";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  OrchestrationV2TurnItem,
  type OrchestratorMcpThreadReadInput,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const threadId = ThreadId.make("thread:mcp-read");
const projection = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null }));
const now = projection.updatedAt;
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:mcp-read"),
  requestNamespace: "mcp-read-test",
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const encodeItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItem));

function item(position: number, text: string, command = false): OrchestrationV2TurnItem {
  const base = {
    id: TurnItemId.make(`item:mcp-read:${position}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    status: "completed" as const,
    title: command ? "Wireless setup" : null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  return command
    ? { ...base, type: "command_execution", input: text }
    : {
        ...base,
        type: "assistant_message",
        messageId: MessageId.make(`message:mcp-read:${position}`),
        text,
        streaming: false,
      };
}

const smallItems = [
  item(0, "Developer settings enable mode on the phone."),
  item(1, "Developer settings alone."),
  item(2, "enable developer mode", true),
  item(3, `${"x".repeat(500)} developer MODE uses the Horizon phone app ${"y".repeat(500)}`),
  item(4, "Developer mode is in the Meta Horizon phone app."),
  item(5, "Unrelated latest reply."),
];

const providerInstanceId = ProviderInstanceId.make("codex");

function boundedRun(ordinal: number, status: "completed" | "running"): OrchestrationV2Run {
  return {
    id: RunId.make(`run:mcp-read:${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:mcp-read:run:${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function dynamicToolItem(
  position: number,
  payload: { readonly toolName: string; readonly input: unknown; readonly output: unknown },
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:mcp-read:${position}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: payload.toolName,
    input: payload.input,
    output: payload.output,
  };
}

const makeHarness = Effect.fn("makeReadHarness")(function* (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  bulk = false,
  runs: ReadonlyArray<OrchestrationV2Run> = [],
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make("event:mcp-read:thread"),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: projection.thread,
  });
  if (bulk) {
    const sql = yield* SqlClient.SqlClient;
    for (let offset = 0; offset < items.length; offset += 100) {
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(
        items.slice(offset, offset + 100).map((row) => ({
          turn_item_id: row.id,
          thread_id: threadId,
          run_id: null,
          node_id: null,
          provider_thread_id: null,
          provider_turn_id: null,
          parent_item_id: null,
          ordinal: row.ordinal,
          type: row.type,
          status: row.status,
          updated_at: DateTime.formatIso(now),
          payload_json: encodeItem(row),
        })),
      )}`;
    }
  } else {
    for (const row of items) {
      yield* store.apply({
        id: EventId.make(`event:${row.id}`),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: row,
      });
    }
  }
  for (const run of runs) {
    yield* store.apply({
      id: EventId.make(`event:${run.id}`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: run,
    });
  }
  const pages: Array<{ limit: number; hydrated: number }> = [];
  const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { activeRunId: null })),
    getProjectThreadRecords: (input, fields, filter) => {
      // Non-child reads must not load every user message in a large thread.
      expect(filter?.messageRoles).toEqual([]);
      return store
        .getThreadRecords(input.threadId, fields, filter)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadManagement.ThreadManagementProjectionLoadError({ ...input, cause }),
          ),
        );
    },
    getThreadRecords: (id, fields, filter) =>
      store
        .getThreadRecords(id, fields, filter)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: id, cause }))),
    getTimelinePage: (id, options) =>
      store.getTimelinePage(id, options).pipe(
        Effect.tap((page) =>
          Effect.sync(() => pages.push({ limit: options.limit, hydrated: page.items.length })),
        ),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: id, cause })),
      ),
  });
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    ),
    Layer.provide(
      Layer.mergeAll(
        layerThreads,
        NodeCrypto.layer,
        ServerSettings.layerTest(),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
  );
  return {
    layer,
    pages,
    read: (input: Omit<OrchestratorMcpThreadReadInput, "threadId"> = {}) =>
      Effect.flatMap(OrchestratorMcpService.OrchestratorMcpService, (service) =>
        service.readThread(scope, { threadId, ...input }),
      ).pipe(Effect.provide(layer)),
  };
});

const layerSqlite = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect("conflicting cursors never spend an Overview page", () =>
  Effect.gen(function* () {
    const { layer, pages } = yield* makeHarness(smallItems);
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = ThreadId.make("overview-read");
    yield* store.apply({
      id: EventId.make("overview-created"),
      type: "thread.created",
      threadId: id,
      occurredAt: now,
      payload: { ...projection.thread, id },
    });
    const overview = {
      ...scope,
      thread: { threadId: id, providerSessionId: "overview", providerInstanceId },
    };
    const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              activeRunForProviderSession: () => Effect.succeed(RunId.make("overview-run")),
            }),
          ),
        ),
      ),
    );
    const conflict = yield* service
      .readThread(overview, {
        threadId,
        afterPosition: 2,
        beforePosition: 4,
      })
      .pipe(Effect.flip);
    for (let page = 0; page < 3; page++) {
      yield* service.readThread(overview, { threadId, limit: 1, beforePosition: 6 - page });
    }
    expect(pages).toHaveLength(3);
    expect(conflict.message).toBe(
      "Send afterPosition to read forward or beforePosition to read back.",
    );
    const fourth = yield* service.readThread(overview, { threadId }).pipe(Effect.flip);
    expect(fourth.message).toContain("three pages");
  }).pipe(Effect.provide(layerSqlite)),
);

const stores = [
  { name: "sqlite", layerStore: layerSqlite },
  {
    name: "memory",
    layerStore: Layer.merge(ProjectionStore.layerMemory, SqlitePersistence.layerMemory),
  },
];

it.effect("reads a page even if an unrelated old run is unreadable", () =>
  Effect.gen(function* () {
    const { read } = yield* makeHarness(smallItems, false, [
      boundedRun(1, "completed"),
      boundedRun(2, "running"),
      boundedRun(4, "completed"),
      boundedRun(5, "completed"),
      { ...boundedRun(7, "completed"), status: "queued" },
    ]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
      WHERE thread_id = ${threadId} AND ordinal = 1`;
    for (const runLimit of [0, 1, 2]) {
      const result = yield* read({ runLimit });
      expect(result.thread).toMatchObject({
        runCount: 5,
        latestRunId: "run:mcp-read:7",
        activeRunId: "run:mcp-read:2",
        status: "running",
      });
      expect(result.recentRuns?.map((run) => run.ordinal)).toEqual([7, 5].slice(0, runLimit));
    }
    // Asking for the damaged run itself must still report the error.
    expect(yield* Effect.flip(read({ runLimit: 5 }))).toMatchObject({
      code: "orchestration_error",
    });
  }).pipe(Effect.provide(layerSqlite)),
);

it.effect("the thread read tool omits private appearance from a decorated chat", () =>
  Effect.gen(function* () {
    const { read } = yield* makeHarness(smallItems);
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply({
      id: EventId.make("mcp-private-appearance"),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: now,
      payload: {
        ...projection.thread,
        appearance: {
          picture: { kind: "image", assetId: "private-picked", mimeType: "image/png" },
          background: { effect: "glyphs", color: "#ba2010" },
        },
        detectedPicture: {
          assetId: "private-detected",
          mimeType: "image/svg+xml",
          color: "#cc8899",
        },
      },
    });
    expect((yield* store.getThread(threadId)).appearance?.picture?.kind).toBe("image");
    const output = yield* read();
    expect(output.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(output)).not.toMatch(
      /private-picked|private-detected|appearance|detectedPicture|#cc8899|glyphs/i,
    );
  }).pipe(Effect.provide(layerSqlite)),
);

it.effect("an item read back by id says where its pasted text is saved", () =>
  Effect.gen(function* () {
    const item = {
      id: TurnItemId.make("item:mcp-read:paste"),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      ordinal: 100,
      title: null,
      type: "user_message" as const,
      messageId: MessageId.make("message:mcp-read:paste"),
      text: "Why does this fail?",
      attachments: [
        {
          type: "file" as const,
          id: "thread-mcp-read-00000000-0000-4000-8000-000000000001",
          name: "pasted-text.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
          source: { _tag: "pasted-text" as const },
        },
      ],
      inputIntent: "turn_start" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const { read } = yield* makeHarness([item]);
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const result = yield* read({ view: "activity", itemId: item.id });
    expect(result.items[0]?.text).toContain(
      `${attachmentsDir}/thread-mcp-read-00000000-0000-4000-8000-000000000001.txt`,
    );
  }).pipe(
    Effect.provide(
      layerSqlite.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-paste-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.each(stores)(
  "$name: recovers original items using ids from shortened handoff history",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const { read } = yield* makeHarness(smallItems);
      const messages = smallItems.flatMap((item) => {
        const message = historicalMessage(item);
        return message === null ? [] : [message];
      });
      // An item carried whole needs no id: there is nothing more to read.
      expect(renderHistory(messages, "Historical context")).not.toContain("; item=");
      const rendered = renderHistory(
        messages.map((message) => ({ ...message, shortened: true as const })),
        "Historical context",
      );
      const ids = [...rendered.matchAll(/; item=([^\]]+)\]/g)].map((match) =>
        TurnItemId.make(match[1]!),
      );
      expect(ids).toEqual(messages.map((message) => message.itemId));
      for (const [index, itemId] of ids.entries()) {
        const result = yield* read({ view: "activity", itemId, maxCharsPerItem: 50_000 });
        const message = messages[index]!;
        expect(result.items[0]?.text).toBe(
          message.kind === "command_execution" ? "$ enable developer mode" : message.text,
        );
        expect(result.items[0]?.nextTextOffset).toBeUndefined();
      }
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: recovers the full text a handoff cut from context-expanded user and subagent items",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const base = {
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const items: Array<OrchestrationV2TurnItem> = [
        {
          ...base,
          id: TurnItemId.make("item:mcp-read:expanded-user"),
          ordinal: 100,
          title: null,
          type: "user_message",
          messageId: MessageId.make("message:mcp-read:expanded-user"),
          ...expandDebugCommand("/debug stale phone"),
          attachments: [],
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
        },
        {
          ...base,
          id: TurnItemId.make("item:mcp-read:subagent"),
          ordinal: 101,
          title: "Review the hinge",
          type: "subagent",
          subagentId: NodeId.make("node:mcp-read:subagent"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          childThreadId: null,
          prompt: "Inspect the hinge tolerances. FULL-PROMPT",
          progress: "Halfway through. FULL-PROGRESS",
          result: "Use a softer stop. FULL-RESULT",
        },
      ];
      const { read } = yield* makeHarness(items);
      const messages = items.flatMap((row) => {
        const carried = handoffMessage(row);
        return carried === null ? [] : [carried];
      });
      expect(messages).toHaveLength(2);
      // The handoff promises a shortened item can be read back whole by its id.
      // That has to include what only the provider projection of a user message
      // contains, and a subagent's task as well as its result.
      const rendered = renderHistory(
        messages.map((message) => ({ ...message, shortened: true as const })),
        "Historical context",
      );
      const ids = [...rendered.matchAll(/; item=([^\]]+)\]/g)].map((match) =>
        TurnItemId.make(match[1]!),
      );
      expect(ids).toEqual(messages.map((message) => message.itemId));
      const user = yield* read({ view: "activity", itemId: ids[0]!, maxCharsPerItem: 50_000 });
      expect(user.items[0]?.text).toBe(messages[0]!.text);
      const subagent = yield* read({
        view: "activity",
        itemId: ids[1]!,
        maxCharsPerItem: 50_000,
      });
      // Result first (a capped read opens with it), then the task; progress is
      // superseded once there is a result.
      expect(subagent.items[0]?.text).toBe(
        "Use a softer stop. FULL-RESULT\n\nTask: Inspect the hinge tolerances. FULL-PROMPT",
      );
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: reads recent feedback across long replies without agent instructions or skipped pages",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const user = (
        position: number,
        text: string,
        automatic = false,
      ): OrchestrationV2TurnItem => ({
        ...(item(position, text) as Extract<
          OrchestrationV2TurnItem,
          { type: "assistant_message" }
        >),
        type: "user_message",
        messageId: MessageId.make("message:feedback:" + position),
        text,
        attachments: [],
        inputIntent: "turn_start",
        createdBy: automatic ? "agent" : "user",
        creationSource: automatic ? "mcp" : "web",
      });
      const history = Array.from({ length: 80 }, (_, i) =>
        i % 20 === 0
          ? user(i, "Feedback " + i)
          : i % 11 === 0
            ? user(i, "Forwarded task", true)
            : item(i, "Long tool summary. ".repeat(300)),
      );
      const { read } = yield* makeHarness(history);
      const latest = yield* read({ view: "user", limit: 2 });
      expect(latest.items.map((row) => row.text)).toEqual(["Feedback 60", "Feedback 40"]);
      expect(latest.recentRuns).toEqual([]);
      expect(latest.hasMore).toBe(true);
      const older = yield* read({ view: "user", beforePosition: latest.prevPosition!, limit: 2 });
      expect(older.items.map((row) => row.text)).toEqual(["Feedback 20", "Feedback 0"]);
      expect(older.hasMore).toBe(false);
      const specific = yield* read({ view: "user", query: "feedback 20" });
      expect(specific.items.map((row) => row.position)).toEqual([20]);
      const all = yield* read({ fromEnd: true });
      expect(JSON.stringify(latest).length).toBeLessThan(JSON.stringify(all).length / 2);
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: tails in position order and pages backwards within the chosen view",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const { read } = yield* makeHarness(smallItems);
      const tail = yield* read({ fromEnd: true, limit: 2 });
      expect(tail.items.map((row) => row.position)).toEqual([4, 5]);
      expect(tail).toMatchObject({ nextPosition: 5, prevPosition: 4, hasMore: true });
      const older = yield* read({ beforePosition: tail.prevPosition!, limit: 2 });
      expect(older.items.map((row) => row.position)).toEqual([1, 3]);
      expect(older).toMatchObject({ prevPosition: 1, hasMore: true });
      const first = yield* read({ beforePosition: older.prevPosition!, limit: 2 });
      expect(first.items.map((row) => row.position)).toEqual([0]);
      expect(first).toMatchObject({ prevPosition: null, hasMore: false });
      const activity = yield* read({ beforePosition: 4, view: "activity", limit: 2 });
      expect(activity.items.map((row) => row.position)).toEqual([2, 3]);
      const empty = yield* read({ beforePosition: 0 });
      expect(empty.items).toEqual([]);
      expect(empty).toMatchObject({ prevPosition: null, nextPosition: null, hasMore: false });
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: preserves forward pages and long-item text recovery",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const { read } = yield* makeHarness(smallItems);
      const first = yield* read({ limit: 2 });
      expect(first.items.map((row) => row.position)).toEqual([0, 1]);
      expect(first).toMatchObject({ nextPosition: 1, hasMore: true });
      expect(first).not.toHaveProperty("prevPosition");
      expect(first).not.toHaveProperty("search");
      const next = yield* read({ afterPosition: first.nextPosition!, limit: 2 });
      expect(next.items.map((row) => row.position)).toEqual([3, 4]);
      expect(next).toMatchObject({ nextPosition: 4, hasMore: true });
      const last = yield* read({ afterPosition: next.nextPosition!, limit: 2 });
      expect(last.items.map((row) => row.position)).toEqual([5]);
      expect(last.hasMore).toBe(false);
      const text = yield* read({ itemId: smallItems[3]!.id, textOffset: 500, maxCharsPerItem: 40 });
      expect(text.items[0]?.text).toBe(" developer MODE uses the Horizon phone a");
      expect(text.items[0]?.nextTextOffset).toBe(540);
      const missingItem = yield* read({ textOffset: text.items[0]!.nextTextOffset! }).pipe(
        Effect.flip,
      );
      expect(missingItem).toMatchObject({ code: "invalid_request" });
      expect(missingItem.message).toContain("itemId");
      const mixed = yield* read({ itemId: smallItems[3]!.id, afterPosition: 3 }).pipe(Effect.flip);
      expect(mixed).toMatchObject({ code: "invalid_request" });
      expect(mixed.message).toContain("afterPosition");
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: searches all words case-insensitively, newest first, with match snippets",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const { read } = yield* makeHarness(smallItems);
      const result = yield* read({ query: "  MODE\tdeveloper ", limit: 1 });
      expect(result.items.map((row) => row.position)).toEqual([4]);
      expect(result).toMatchObject({
        prevPosition: 4,
        nextPosition: null,
        hasMore: true,
        search: { hasMoreMatches: true },
      });
      const older = yield* read({
        query: "developer mode",
        beforePosition: result.prevPosition!,
        maxCharsPerItem: 32,
      });
      expect(older.items.map((row) => row.position)).toEqual([3, 0]);
      expect(older.items[0]?.snippet).toContain("developer MODE uses the Horizon phone app");
      expect(older.items[0]?.snippet?.length).toBeLessThanOrEqual(242);
      expect(older.items[0]?.text).toBeUndefined();
      const fullMatch = yield* read({ itemId: older.items[0]!.itemId });
      expect(fullMatch.items[0]?.text).toContain("developer MODE uses the Horizon phone app");
      expect(older).toMatchObject({
        prevPosition: null,
        hasMore: false,
        search: { hasMoreMatches: false },
      });
      const activity = yield* read({ query: "mode wireless", view: "activity" });
      expect(activity.items.map((row) => row.position)).toEqual([2]);
      expect(activity.items[0]?.snippet).toContain("Wireless setup");
      const noMatch = yield* read({ query: "absent" });
      expect(noMatch.items).toEqual([]);
      expect(noMatch.search).toEqual({
        scannedItems: 5,
        scanLimitReached: false,
        hasMoreMatches: false,
      });
      for (const input of [
        { query: " " },
        { query: "mode", afterPosition: 0 },
        { fromEnd: true, afterPosition: 0 },
        { query: "mode", itemId: smallItems[0]!.id },
      ]) {
        const error = yield* read(input).pipe(Effect.flip);
        expect(error).toMatchObject({ code: "invalid_request" });
      }
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: every page of an emoji survives UTF-8 transport, even with a one-unit budget",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const text = "🫐".repeat(50) + "xfind" + "🫐".repeat(100);
      const message = item(0, text);
      const { read } = yield* makeHarness([message]);
      const first = (yield* read({ maxCharsPerItem: 1 })).items[0]!;
      expect(first).toMatchObject({ text: "🫐", nextTextOffset: 2 });
      const next = (yield* read({
        itemId: message.id,
        textOffset: first.nextTextOffset!,
        maxCharsPerItem: 3,
      })).items[0]!;
      expect(next).toMatchObject({ text: "🫐", nextTextOffset: 4 });
      const match = (yield* read({ query: "find" })).items[0]!;
      expect(match.snippet).toContain("find");
      expect(match.snippet).toBe(Buffer.from(match.snippet!).toString());
      expect(match.snippet!.length).toBeLessThanOrEqual(242);
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: bounds a page by items and characters and pages through the rest",
  ({ layerStore }) =>
    Effect.gen(function* () {
      // 4,000 UTF-16 units lands inside this emoji, between its two surrogates.
      const splitText = `${"a".repeat(3_999)}🧪${"b".repeat(100)}`;
      const pageText = "x".repeat(splitText.length);
      const toolPayload = {
        toolName: "search",
        input: { query: "mode" },
        output: { blob: "y".repeat(5_000) },
      };
      const compactToolText = `search ${JSON.stringify(toolPayload.input)}\n${JSON.stringify(
        toolPayload.output,
      )}`;
      const messages = [
        item(0, splitText),
        ...Array.from({ length: 19 }, (_, index) => item(index + 1, pageText)),
      ];
      const tool = dynamicToolItem(messages.length, toolPayload);
      const olderCompleted = boundedRun(1, "completed");
      const active = boundedRun(2, "running");
      const latestCompleted = boundedRun(3, "completed");
      const { read } = yield* makeHarness([...messages, tool], false, [
        olderCompleted,
        active,
        latestCompleted,
      ]);

      // A page stops at 15 items or ~30k chars, whichever comes first.
      const first = yield* read();
      const firstCount = first.items.length;
      expect(firstCount).toBeGreaterThan(1);
      expect(firstCount).toBeLessThan(15);
      expect(JSON.stringify(first).length).toBeLessThan(31_000);
      expect(first.items.map((row) => row.position)).toEqual(
        Array.from({ length: firstCount }, (_, index) => index),
      );
      expect(first).toMatchObject({ nextPosition: firstCount - 1, hasMore: true });
      expect(first.recentRuns).toEqual([
        expect.objectContaining({
          runId: latestCompleted.id,
          ordinal: 3,
          status: "completed",
          model: "gpt-5",
        }),
      ]);
      expect(first.thread).toMatchObject({
        runCount: 3,
        latestRunId: latestCompleted.id,
        activeRunId: active.id,
        itemCount: 21,
      });
      for (const row of first.items) {
        const end = row.position === 0 ? 3_999 : 4_000;
        expect(row.text).toHaveLength(end);
        expect(row).toMatchObject({ textTruncated: true, nextTextOffset: end });
      }
      expect(first.items[0]?.text).toBe(splitText.slice(0, 3_999));
      expect(splitText.codePointAt(3_999)).toBeGreaterThan(0xffff);

      const continued = yield* read({
        itemId: messages[0]!.id,
        textOffset: first.items[0]!.nextTextOffset!,
      });
      expect(continued.items).toHaveLength(1);
      expect(continued.items[0]).toMatchObject({
        text: splitText.slice(3_999),
      });
      expect(continued.items[0]?.textTruncated).toBeUndefined();
      expect(continued.items[0]?.nextTextOffset).toBeUndefined();
      expect(`${first.items[0]?.text ?? ""}${continued.items[0]?.text ?? ""}`).toBe(splitText);
      expect(
        Buffer.from(first.items[0]!.text!).toString() +
          Buffer.from(continued.items[0]!.text!).toString(),
      ).toBe(splitText);
      expect(continued.hasMore).toBe(false);

      const remainder = yield* read({ afterPosition: first.nextPosition! });
      expect(remainder.items[0]?.position).toBe(firstCount);
      expect(
        remainder.items.every((row) => row.textTruncated && row.nextTextOffset === 4_000),
      ).toBe(true);

      // The newest page that fits pages back from its first item.
      const newest = yield* read({ fromEnd: true });
      // The tool call is activity, outside the default messages view.
      expect(newest.items.at(-1)?.position).toBe(19);
      expect(newest).toMatchObject({ hasMore: true, prevPosition: newest.items[0]?.position });

      const contractMaxPage = yield* read({
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 50_000,
      });
      expect(JSON.stringify(contractMaxPage).length).toBeLessThan(31_000);
      expect(contractMaxPage.items[0]).toMatchObject({
        text: splitText,
      });
      expect(
        contractMaxPage.items.slice(1).every((row) => row.text === pageText && !row.textTruncated),
      ).toBe(true);
      expect(contractMaxPage).toMatchObject({
        hasMore: true,
        nextPosition: contractMaxPage.items.at(-1)?.position,
      });
      expect(contractMaxPage.recentRuns!.map((run) => run.ordinal)).toEqual([3, 2, 1]);

      expect(compactToolText.length).toBeGreaterThan(4_000);
      expect(compactToolText.length).toBeLessThan(20_000);
      // One line break, between what was asked and what came back: no indentation.
      expect(compactToolText.split("\n")).toHaveLength(2);
      const toolChunk = yield* read({ itemId: tool.id });
      expect(toolChunk.items[0]).toMatchObject({
        type: "dynamic_tool",
        text: compactToolText.slice(0, 4_000),
        textTruncated: true,
        nextTextOffset: 4_000,
      });
      expect(toolChunk.items[0]?.text).not.toBe(
        JSON.stringify(toolPayload, null, 2).slice(0, 4_000),
      );
      const toolRest = yield* read({ itemId: tool.id, textOffset: 4_000 });
      expect(toolRest.items[0]).toMatchObject({
        text: compactToolText.slice(4_000),
      });
      expect(`${toolChunk.items[0]?.text ?? ""}${toolRest.items[0]?.text ?? ""}`).toBe(
        compactToolText,
      );
      const toolFull = yield* read({ itemId: tool.id, maxCharsPerItem: 20_000 });
      expect(toolFull.items[0]).toMatchObject({
        text: compactToolText,
      });
      const toolContractMax = yield* read({ itemId: tool.id, maxCharsPerItem: 50_000 });
      expect(toolContractMax.items[0]?.text).toBe(compactToolText);
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(stores)(
  "$name: shows a tool call as what was asked and what the tool wrote",
  ({ layerStore }) =>
    Effect.gen(function* () {
      const data = { rows: [{ name: 'a "b"' }], total: 1 };
      const calls: ReadonlyArray<readonly [unknown, string]> = [
        // What a tool wrote stands as it is, without the escapes of JSON around it.
        ['line "one"\nline two', '\nline "one"\nline two'],
        [{ content: [{ type: "text", text: '{"a":"b"}' }] }, '\n{"a":"b"}'],
        [
          [
            { type: "text", text: "first" },
            { type: "text", text: "second" },
          ],
          "\nfirst\nsecond",
        ],
        [
          { content: [{ type: "text", text: "No such file" }], isError: true },
          "\nFailed: No such file",
        ],
        // An MCP tool sends one answer twice; it is shown once.
        [
          { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
          `\n${JSON.stringify(data)}`,
        ],
        // Anything else keeps every field.
        [
          { content: [{ type: "text", text: "short" }], structuredContent: data },
          `\n${JSON.stringify({ content: [{ type: "text", text: "short" }], structuredContent: data })}`,
        ],
        [data, `\n${JSON.stringify(data)}`],
        [{ content: [], isError: true }, '\n{"content":[],"isError":true}'],
        // One that still runs has no answer yet.
        [null, ""],
      ];
      const { read } = yield* makeHarness(
        calls.map(([output], index) =>
          dynamicToolItem(index, { toolName: "mcp__files__look", input: { path: "a" }, output }),
        ),
      );
      const page = yield* read({ view: "activity", fromEnd: false });
      expect(page.items.map((row) => row.text)).toEqual(
        calls.map(([, text]) => `mcp__files__look {"path":"a"}${text}`),
      );
      const found = yield* read({ query: "such file", view: "activity" });
      expect(found.items.map((row) => row.position)).toEqual([3]);
    }).pipe(Effect.provide(layerStore)),
);

it.live(
  "searches a 20,000-item SQLite thread in one call and pages every match once, newest first",
  () =>
    Effect.gen(function* () {
      const matchPositions = [18_999, 12_345, 500, 3];
      const items = Array.from({ length: 20_000 }, (_, index) =>
        item(
          index,
          matchPositions.includes(index) ? "developer mode uses the phone" : "unrelated reply",
        ),
      );
      const { read, pages } = yield* makeHarness(items, true);
      const tailStart = performance.now();
      const tail = yield* read({ fromEnd: true, limit: 10 });
      const tailMs = performance.now() - tailStart;
      expect(tail.items.map((row) => row.position)).toEqual(
        Array.from({ length: 10 }, (_, i) => 19_990 + i),
      );
      expect(pages.splice(0)).toEqual([{ limit: 10, hydrated: 10 }]);
      const searchStart = performance.now();
      const first = yield* read({ query: "developer mode", limit: 1 });
      const searchMs = performance.now() - searchStart;
      // A match 1,000 items back is found by the first call.
      expect(first.items.map((row) => row.position)).toEqual([18_999]);
      expect(first.hasMore).toBe(true);
      // Batches grow, so a long scan does not pay a page per 100 items.
      expect(pages.slice(0, 4).map((page) => page.limit)).toEqual([100, 200, 400, 800]);
      expect(pages.every((page) => page.limit <= 2_000)).toBe(true);
      const seen = first.items.map((row) => row.position);
      let cursor = first;
      while (cursor.search?.hasMoreMatches !== false) {
        cursor = yield* read({
          query: "developer mode",
          beforePosition: cursor.prevPosition!,
          limit: 1,
        });
        seen.push(...cursor.items.map((row) => row.position));
      }
      expect(seen).toEqual(matchPositions);
      expect(cursor).toMatchObject({ prevPosition: null, hasMore: false });
      // A whole-thread miss covers every item once, in as many calls as the budget needs.
      let scanned = 0;
      let none = yield* read({ query: "absent words" });
      while (true) {
        expect(none.items).toEqual([]);
        scanned += none.search!.scannedItems;
        if (none.search!.hasMoreMatches === false) break;
        expect(none.search).toMatchObject({ scanLimitReached: true, hasMoreMatches: null });
        none = yield* read({ query: "absent words", beforePosition: none.prevPosition! });
      }
      expect(scanned).toBe(20_000);
      expect(none).toMatchObject({ prevPosition: null, hasMore: false });
      const exhausted = yield* read({ query: "developer mode", beforePosition: 10 });
      expect(exhausted).toMatchObject({
        items: [{ position: 3 }],
        prevPosition: null,
        hasMore: false,
        search: { scannedItems: 10, scanLimitReached: false, hasMoreMatches: false },
      });
      yield* Effect.logInfo(
        `20,000-item SQLite thread: tail(10) ${tailMs.toFixed(1)}ms, search to 18,999 ${searchMs.toFixed(1)}ms`,
      ).pipe(
        Effect.provideService(References.MinimumLogLevel, "Info"),
        Effect.provide(Logger.layer([Logger.consoleLogFmt])),
      );
    }).pipe(Effect.provide(layerSqlite)),
);

it.live(
  "searches a 200,000-item thread within the time budget and resumes where it stopped",
  () =>
    Effect.gen(function* () {
      const total = 200_000;
      const { read } = yield* makeHarness([]);
      // Bulk-insert synthetic items in SQL: encoding 200k items in JS would dominate the test.
      const sql = yield* SqlClient.SqlClient;
      const template = encodeItem(item(777_777, "__TEXT__"));
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${total})
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        SELECT 'item:mcp-read:' || i, ${threadId}, i, 'assistant_message', 'completed',
          ${DateTime.formatIso(now)},
          replace(replace(${template}, '777777', CAST(i AS TEXT)), '__TEXT__',
            CASE WHEN i % 40000 = 7 THEN 'the meme coin launch plan' ELSE 'unrelated reply' END)
        FROM n
      `;
      const expected = [160_007, 120_007, 80_007, 40_007, 7];
      const seen: Array<number> = [];
      let beforePosition: number | undefined;
      let calls = 0;
      while (true) {
        const started = performance.now();
        const result = yield* read({
          query: "MEME coin",
          limit: 50,
          ...(beforePosition === undefined ? {} : { beforePosition }),
        });
        const elapsedMs = performance.now() - started;
        calls++;
        // The budget is checked between batches, so allow one batch past it.
        expect(elapsedMs).toBeLessThan(6_000);
        seen.push(...result.items.map((row) => row.position));
        if (result.search?.hasMoreMatches === false) {
          expect(result).toMatchObject({ prevPosition: null, hasMore: false });
          break;
        }
        // Stopped by the budget: it says how far back it got and continues from there.
        expect(result.search).toMatchObject({ scanLimitReached: true, hasMoreMatches: null });
        expect(result.search!.scannedItems).toBeGreaterThan(1_000);
        expect(result.prevPosition).toBe((beforePosition ?? total) - result.search!.scannedItems);
        beforePosition = result.prevPosition!;
        expect(calls).toBeLessThan(50);
      }
      expect(seen).toEqual(expected);
      yield* Effect.logInfo(
        `200,000-item SQLite thread: whole-thread search in ${calls} call(s)`,
      ).pipe(
        Effect.provideService(References.MinimumLogLevel, "Info"),
        Effect.provide(Logger.layer([Logger.consoleLogFmt])),
      );
    }).pipe(Effect.provide(layerSqlite)),
  120_000,
);

it.effect.each(stores)("$name: search returns nothing the plain read hides", ({ layerStore }) =>
  Effect.gen(function* () {
    const rolledBack = { ...boundedRun(1, "completed"), status: "rolled_back" as const };
    const kept = boundedRun(2, "completed");
    const items = [
      { ...item(0, "hidden meme coin draft"), runId: rolledBack.id },
      { ...item(1, "kept meme coin notes"), runId: kept.id },
    ];
    const { read } = yield* makeHarness(items, false, [rolledBack, kept]);
    const plain = yield* read({ view: "activity", limit: 50 });
    expect(plain.items.map((row) => row.itemId)).toEqual([items[1]!.id]);
    for (const view of ["messages", "activity"] as const) {
      const search = yield* read({ query: "meme coin", view });
      expect(search.items.map((row) => row.itemId)).toEqual([items[1]!.id]);
      expect(search.search).toMatchObject({ hasMoreMatches: false });
    }
    const direct = yield* read({ itemId: items[0]!.id });
    expect(direct.items).toEqual([]);
  }).pipe(Effect.provide(layerStore)),
);
