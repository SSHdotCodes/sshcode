import {
  EnvironmentId,
  EventId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION } from "@t3tools/client-runtime/platform";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import {
  sortActiveThreadsByOrderKey,
  sortThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  presentSessionBoxCached,
  sessionBoxSiblingShare,
  sessionBoxFacesFor,
} from "@t3tools/client-runtime/state/session-boxes";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, test } from "vite-plus/test";

import { rankSidebarSearchResults } from "./components/Sidebar.logic";
import {
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
} from "./connection/thread-cache-encoding";
import {
  deriveMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
} from "./components/chat/MessagesTimeline.logic";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
} from "./session-logic";
import { makeThreadFixture, makeThreadProjectionFixture } from "./test-fixtures";

// Run with `vp test bench apps/web/src/desktopPerformance.bench.ts --run --reporter verbose`.
function measure(name: string, operation: () => unknown, iterations = 1) {
  operation();
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    for (let index = 0; index < iterations; index += 1) operation();
    return (performance.now() - start) / iterations;
  }).sort((a, b) => a - b);
  console.log(JSON.stringify({ name, medianMs: samples[2], minMs: samples[0], maxMs: samples[4] }));
}

function makeHistory(count: number, endWithCommand = false): OrchestrationV2ThreadProjection {
  const projection = makeThreadProjectionFixture();
  const turnItems: OrchestrationV2TurnItem[] = Array.from({ length: count }, (_, index) => {
    const time = DateTime.makeUnsafe(Date.UTC(2026, 8, 4) + index * 1000);
    const base = {
      id: TurnItemId.make(`item-${index}`),
      threadId: projection.thread.id,
      runId: RunId.make(`run-${Math.floor(index / 5)}`),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index,
      status: "completed" as const,
      title: null,
      startedAt: time,
      completedAt: time,
      updatedAt: time,
    };
    if (endWithCommand && index === count - 1) {
      return { ...base, type: "command_execution", input: "pnpm test", output: "Starting" };
    }
    switch (index % 5) {
      case 0:
        return {
          ...base,
          type: "user_message",
          messageId: MessageId.make(`message-${index}`),
          text: "Inspect the repository",
          attachments: [],
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
        };
      case 1:
        return {
          ...base,
          type: "reasoning",
          text: "Consider the implementation. ".repeat(30),
          streaming: false,
        };
      case 2:
        return {
          ...base,
          type: "dynamic_tool",
          toolName: "read_file",
          input: { path: `/repo/src/file-${index}.ts` },
          output: "file contents\n".repeat(100),
        };
      case 3:
        return {
          ...base,
          type: "file_change",
          fileName: `src/file-${index}.ts`,
          diffStr: "@@ -1 +1 @@\n-before\n+after\n".repeat(50),
        };
      default:
        return {
          ...base,
          type: "assistant_message",
          messageId: MessageId.make(`message-${index}`),
          text: "Here is the result. ".repeat(30),
          streaming: false,
        };
    }
  });
  return {
    ...projection,
    turnItems,
    visibleTurnItems: turnItems.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    })),
  };
}

describe("desktop large-data performance", () => {
  test.each([50, 1_000, 5_000])("thread cache with %i items", (count) => {
    const history = makeHistory(count, true);
    const projection: OrchestrationV2ThreadProjection = {
      ...history,
      messages: history.turnItems.flatMap((item) => {
        if (item.type !== "assistant_message" && item.type !== "user_message") return [];
        return [
          {
            id: item.messageId,
            threadId: item.threadId,
            runId: item.runId,
            nodeId: null,
            role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
            createdBy: item.type === "user_message" ? ("user" as const) : ("agent" as const),
            creationSource: item.type === "user_message" ? ("web" as const) : ("provider" as const),
            text: item.text,
            attachments: [],
            streaming: false,
            createdAt: item.updatedAt,
            updatedAt: item.updatedAt,
          },
        ];
      }),
    };
    const stored = {
      schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      environmentId: EnvironmentId.make("desktop-benchmark"),
      threadId: projection.thread.id,
    };
    const encode = makeStoredThreadSnapshotEncoder();
    const save = (changed: OrchestrationV2ThreadProjection, encoder = encode) =>
      Effect.runSync(
        encoder({ ...stored, snapshot: { snapshotSequence: 2, projection: changed } }),
      );
    const serialized = save(projection);
    const decoded = Effect.runSync(decodeStoredThreadSnapshot(serialized));
    expect(decoded.snapshot.projection.visibleTurnItems).toHaveLength(count);
    console.log(
      JSON.stringify({
        name: `cache:bytes:${count}`,
        bytes: new TextEncoder().encode(serialized).length,
      }),
    );
    measure(`cache:first-save:${count}`, () => save(projection, makeStoredThreadSnapshotEncoder()));
    measure(`cache:fresh-rows:${count}`, () =>
      save({
        ...projection,
        messages: projection.messages.map((message) => ({ ...message })),
        visibleTurnItems: projection.visibleTurnItems.map((row) => ({ ...row })),
      }),
    );
    const last = projection.visibleTurnItems.at(-1)!;
    if (last.item.type !== "command_execution") throw new Error("Expected an active command");
    const command = last.item;
    let chunk = 0;
    measure(`cache:one-change:${count}`, () => {
      const item = { ...command, output: `chunk-${chunk++}` };
      return save({
        ...projection,
        visibleTurnItems: projection.visibleTurnItems.with(count - 1, { ...last, item }),
        turnItems: projection.turnItems.with(count - 1, item),
      });
    });
    measure(`cache:restore:${count}`, () => Effect.runSync(decodeStoredThreadSnapshot(serialized)));
  });

  test.each([1_000, 5_000])("history with %i items", (count) => {
    const history = makeHistory(count);
    const input = {
      visibleTurnItems: history.visibleTurnItems,
      optimisticMessages: [],
      liveThoughts: true,
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems(input);
    const context = {
      timelineEntries: entries,
      isWorking: true,
      turnDiffSummaries: [],
      supportsConversationRollback: true,
    };
    measure(`entries:${count}`, () => deriveTimelineEntriesFromVisibleTurnItems(input), 5);
    measure(`timeline:${count}`, () => deriveMessagesTimelineRows(context), 5);
    // The historical tool fixture already has a final answer after it. Also
    // exercise the usual case where the tool is last and its run is active.
    for (const scenario of [
      "assistant_message",
      "reasoning",
      "dynamic_tool",
      "active_dynamic_tool",
      "command_execution",
    ] as const) {
      const kind = scenario === "active_dynamic_tool" ? "dynamic_tool" : scenario;
      const activeTool = scenario === "active_dynamic_tool" || scenario === "command_execution";
      const source = kind === "command_execution" ? makeHistory(count, true) : history;
      const index = source.turnItems.findLastIndex((item) => item.type === kind);
      const original = source.turnItems[index]!;
      const hasOutput = kind === "dynamic_tool" || kind === "command_execution";
      const live = {
        ...original,
        status: "running" as const,
        completedAt: null,
        ...(hasOutput ? {} : { streaming: true }),
      };
      const initialHistory =
        scenario === "active_dynamic_tool"
          ? {
              ...history,
              turnItems: history.turnItems.slice(0, index + 1),
              visibleTurnItems: history.visibleTurnItems.slice(0, index + 1),
            }
          : source;
      const streamContext = activeTool ? { ...context, runningRunId: live.runId } : context;
      const initial = applyOrchestrationV2ProjectionEvent(initialHistory, {
        id: EventId.make("start"),
        type: "turn-item.updated",
        threadId: source.thread.id,
        occurredAt: source.updatedAt,
        payload: live,
      })!;
      measure(`stream:${scenario}:${count}:20`, () => {
        let projection = initial;
        let entryState = deriveTimelineEntriesFromVisibleTurnItemsWithState({
          ...input,
          visibleTurnItems: projection.visibleTurnItems,
        });
        let rowState = deriveMessagesTimelineRowsWithState({
          ...streamContext,
          timelineEntries: entryState.entries,
        });
        for (let chunk = 0; chunk < 20; chunk += 1) {
          const payload = {
            ...live,
            ...(hasOutput ? { output: `chunk ${chunk}` } : { text: `chunk ${chunk}` }),
          };
          projection = applyOrchestrationV2ProjectionEvent(projection, {
            id: EventId.make(`event-${chunk}`),
            type: "turn-item.updated",
            threadId: source.thread.id,
            occurredAt: source.updatedAt,
            payload,
          })!;
          entryState = deriveTimelineEntriesFromVisibleTurnItemsWithState(
            { ...input, visibleTurnItems: projection.visibleTurnItems },
            entryState,
          );
          rowState = deriveMessagesTimelineRowsWithState(
            { ...streamContext, timelineEntries: entryState.entries },
            rowState,
          );
        }
        if (activeTool) {
          expect(
            rowState.rows.some((row) => row.kind === "work-live" && row.entry.id === live.id),
          ).toBe(true);
        } else {
          expect(rowState.rows.length).toBeGreaterThan(0);
        }
      });
    }
  });

  test.each([120, 1_000, 5_000])(
    "sidebar activity with %i chats",
    (count) => {
      const now = Date.UTC(2026, 8, 4);
      const threads = Array.from({ length: count }, (_, index) =>
        makeThreadFixture({
          id: ThreadId.make(`session-${index}`),
          title: `Improve the workspace browser for project ${index} and its keyboard shortcuts`,
          createdAt: new Date(now - index * 1_000).toISOString(),
        }),
      );
      let tick = 0;
      const update = (move: boolean) => {
        const changed = move ? threads.pop()! : threads.shift()!;
        threads.unshift({ ...changed, updatedAt: new Date(now + ++tick).toISOString() });
        const siblingShare = sessionBoxSiblingShare(threads.map((thread) => thread.title));
        const faces = sessionBoxFacesFor(threads);
        return threads.map((thread) =>
          presentSessionBoxCached(thread, {
            now,
            compact: true,
            unseen: false,
            siblingShare,
            face: faces.get(thread.id),
          }),
        );
      };
      measure(`sidebar:box-update:${count}`, () => update(false), 5);
      const initialFaces = sessionBoxFacesFor(threads);
      measure(`sidebar:box-reorder:${count}`, () => update(true));
      expect(sessionBoxFacesFor(threads)).toEqual(initialFaces);
      measure(`sidebar:box-filter:${count}`, () => {
        sessionBoxFacesFor(threads.slice(0, 16));
        return sessionBoxFacesFor(threads);
      });
      expect(sessionBoxFacesFor(threads)).toEqual(initialFaces);
    },
    60_000,
  );

  test.each([1_000, 5_000])("sidebar with %i chats", (count) => {
    const threads = Array.from({ length: count }, (_, index) =>
      makeThreadFixture({
        id: ThreadId.make(`thread-${index}`),
        title: `Chat ${index}`,
        createdAt: new Date(Date.UTC(2026, 8, 4) + ((index * 997) % count) * 1000).toISOString(),
      }),
    );
    measure(`sidebar:sort:${count}`, () => sortThreads(threads, "updated_at"), 10);
    measure(`sidebar:active:${count}`, () => sortActiveThreadsByOrderKey(threads), 10);
    measure(
      `sidebar:search:${count}`,
      () => rankSidebarSearchResults({ known: threads, matches: [], query: "chat 9" }),
      10,
    );
    const siblingShare = sessionBoxSiblingShare(threads.map((thread) => thread.title));
    const faces = sessionBoxFacesFor(threads);
    let now = Date.UTC(2026, 8, 4);
    measure(`sidebar:box-clock:${count}`, () => {
      now += 1_000;
      return threads.map((thread) =>
        presentSessionBoxCached(thread, {
          now,
          unseen: false,
          compact: true,
          siblingShare,
          face: faces.get(thread.id),
        }),
      );
    });
  });
});
