import { describe, expect, it } from "vite-plus/test";
import {
  type ThreadPullRequestLink,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  applyOrchestrationV2ProjectionEvent,
  findProjectedSubagent,
  visibleTurnItemsRevision,
} from "./orchestrationV2Projection.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const threadId = ThreadId.make("thread-reducer");
const runId = RunId.make("run-reducer");
const run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make("message-reducer"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;

function commandItem(
  id: string,
  output = "done",
  ordinal = 1,
): Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input: "pwd",
    output,
    exitCode: 0,
  };
}
const emptyProjection = {
  thread: {
    id: threadId,
    projectId: ProjectId.make("project-reducer"),
    title: "Reducer",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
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
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
} as OrchestrationV2ThreadProjection;

describe("applyOrchestrationV2ProjectionEvent", () => {
  it("applies a compact PR sync without replacing other links or thread metadata", () => {
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      url: `https://github.com/pingdotgg/t3code/pull/${number}`,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
    });
    const links = [link(1), link(2)];
    const projection = {
      ...emptyProjection,
      thread: { ...emptyProjection.thread, pullRequests: links },
    };
    const updated = { ...links[1]!, source: "agent" as const };
    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "compact-sync" as OrchestrationV2DomainEvent["id"],
      type: "thread.pull-request-link-updated",
      threadId,
      occurredAt: now,
      payload: updated,
    });
    expect(next?.thread).toEqual({ ...projection.thread, pullRequests: [links[0], updated] });
    expect(next?.thread.pullRequests?.[0]).toBe(links[0]);
  });

  it("keeps live token usage and the generation rate when the terminal provider turn omits them", () => {
    const providerTurnId = ProviderTurnId.make("provider-turn-reducer");
    const running = {
      id: providerTurnId,
      providerThreadId: ProviderThreadId.make("provider-thread-reducer"),
      nodeId: NodeId.make("provider-node-reducer"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: now,
      completedAt: null,
      tokenUsage: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        updatedAt: "2026-08-29T00:00:00.000Z",
      },
      generation: {
        basis: "end-to-end" as const,
        outputTokens: 800,
        generatingMs: 9_000,
        replies: 3,
        totalOutputTokens: 812,
        updatedAt: "2026-08-29T00:00:00.000Z",
      },
    };
    const projection = { ...emptyProjection, providerTurns: [running] };
    const event = {
      id: "event-provider-turn-terminal",
      type: "provider-turn.updated",
      threadId,
      driver: "codex",
      occurredAt: now,
      payload: {
        ...running,
        status: "completed",
        completedAt: now,
        tokenUsage: undefined,
        generation: undefined,
      },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);

    expect(next?.providerTurns[0]?.status).toBe("completed");
    expect(next?.providerTurns[0]?.tokenUsage).toEqual(running.tokenUsage);
    expect(next?.providerTurns[0]?.generation).toEqual(running.generation);

    const declined = applyOrchestrationV2ProjectionEvent(next!, {
      ...event,
      type: "provider-turn.updated",
      payload: { ...running, steeringUnavailable: true },
    });
    expect(declined?.providerTurns[0]).toMatchObject({
      status: "completed",
      completedAt: now,
      steeringUnavailable: true,
    });
  });

  it("keeps the thread's activity time when recovery ends leftover work", () => {
    const item = { ...commandItem("item-stale"), status: "cancelled" as const };
    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "recovery-cleanup" as OrchestrationV2DomainEvent["id"],
      type: "turn-item.updated",
      threadId,
      cleanup: true,
      occurredAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      payload: item,
    });
    expect(next?.turnItems).toEqual([item]);
    expect(next?.updatedAt).toEqual(emptyProjection.updatedAt);
  });

  it("applies thread lifecycle payloads instead of leaving stale metadata", () => {
    const archivedAt = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
    const event = {
      id: "event-archive",
      type: "thread.archived",
      threadId,
      occurredAt: archivedAt,
      payload: { ...emptyProjection.thread, archivedAt, updatedAt: archivedAt },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(emptyProjection, event);
    expect(next?.thread.archivedAt).toEqual(archivedAt);
    expect(next?.updatedAt).toEqual(archivedAt);
  });

  it("ignores events for another thread", () => {
    const event = {
      id: "event-other",
      type: "thread.deleted",
      threadId: ThreadId.make("thread-other"),
      occurredAt: now,
      payload: { ...emptyProjection.thread, id: ThreadId.make("thread-other"), deletedAt: now },
    } as OrchestrationV2DomainEvent;

    expect(applyOrchestrationV2ProjectionEvent(emptyProjection, event)).toBe(emptyProjection);
  });

  it("preserves visible row identity when run updates do not change membership", () => {
    const item = commandItem("item-stable");
    const visibleTurnItems = [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      },
    ];
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [item],
      visibleTurnItems,
    };
    const event = {
      id: "event-run-update",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "completed" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).toBe(visibleTurnItems);
    expect(next?.visibleTurnItems[0]).toBe(visibleTurnItems[0]);
  });

  it("replaces only the updated visible item when membership is unchanged", () => {
    const first = commandItem("item-first", "first");
    const second = commandItem("item-second", "second");
    const firstRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: first.id,
      item: first,
    };
    const secondRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: second.id,
      item: second,
    };
    const updated = commandItem("item-first", "streamed output");
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [first, second],
      visibleTurnItems: [firstRow, secondRow],
    };
    const event = {
      id: "event-item-update",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: updated,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).not.toBe(projection.visibleTurnItems);
    expect(next?.visibleTurnItems[0]).not.toBe(firstRow);
    expect(next?.visibleTurnItems[0]?.item).toBe(updated);
    expect(next?.visibleTurnItems[1]).toBe(secondRow);
  });

  it("inserts live turn items by authoritative ordinal", () => {
    const queuedFuture = commandItem("item-queued-future", "queued", 300);
    const activeAssistant = commandItem("item-active-assistant", "done", 201);
    const queuedRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: queuedFuture.id,
      item: queuedFuture,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [queuedFuture],
      visibleTurnItems: [queuedRow],
    };
    const event = {
      id: "event-active-assistant",
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: activeAssistant,
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
      activeAssistant.id,
      queuedFuture.id,
    ]);
    expect(next?.visibleTurnItems.map((row) => row.position)).toEqual([0, 1]);
  });

  describe("partial timeline", () => {
    const queuedRunId = RunId.make("run-queued");
    const steerRunId = RunId.make("run-steer");
    const queuedRun = { ...run, id: queuedRunId, ordinal: 2, status: "queued" } as const;
    const steerRun = { ...run, id: steerRunId, ordinal: 3, status: "completed" } as const;
    const runItem = (id: string, itemRunId: RunId, ordinal: number) => ({
      ...commandItem(id, id, ordinal),
      runId: itemRunId,
    });
    const windowOf = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      items: ReadonlyArray<OrchestrationV2TurnItem>,
    ): OrchestrationV2ThreadProjection => ({
      ...emptyProjection,
      runs,
      turnItems: items,
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
    });
    const itemEvent = (payload: OrchestrationV2TurnItem) =>
      ({
        id: `event-${payload.id}`,
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;
    it("appends newer items and repairs noncanonical positions on a partial page", () => {
      const initial = windowOf([run], [runItem("first", run.id, 1)]);
      for (const position of [0, 42]) {
        const page = {
          ...initial,
          visibleTurnItems: [{ ...initial.visibleTurnItems[0]!, position }],
        };
        const next = applyOrchestrationV2ProjectionEvent(
          page,
          itemEvent(runItem("next", run.id, 2)),
          { partialTimeline: true, latestLocalTurnOrdinal: 1 },
        );
        expect(next?.visibleTurnItems.map((row) => [row.sourceItemId, row.position])).toEqual([
          ["first", 0],
          ["next", 1],
        ]);
      }
    });
    const runEvent = (payload: OrchestrationV2Run) =>
      ({
        id: `event-${payload.id}-${payload.status}`,
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload,
      }) as OrchestrationV2DomainEvent;

    it("shows a queued run that starts after a newer steer raised the watermark", () => {
      // Run 2 was queued first, run 3 was steered in and ran first. Its items
      // sit in run 3's band and already raised the watermark past run 2's band.
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      let projection: OrchestrationV2ThreadProjection | null = windowOf(
        [run, queuedRun, steerRun],
        steerItems,
      );
      let latestLocalTurnOrdinal = 3_000_002;
      // Same order the orchestrator commits a queued start: the user message
      // lands while the run is still queued, then the run starts and replies.
      const queuedUser = runItem("item-queued-user", queuedRunId, 2_000_001);
      const queuedReply = runItem("item-queued-reply", queuedRunId, 2_000_002);
      for (const event of [
        itemEvent(queuedUser),
        runEvent({ ...queuedRun, status: "running" }),
        itemEvent(queuedReply),
        runEvent({ ...queuedRun, status: "completed" }),
      ]) {
        projection = applyOrchestrationV2ProjectionEvent(projection, event, {
          partialTimeline: true,
          latestLocalTurnOrdinal,
        });
        if (event.type === "turn-item.updated") {
          latestLocalTurnOrdinal = Math.max(latestLocalTurnOrdinal, event.payload.ordinal);
        }
      }

      expect(projection?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        queuedUser.id,
        queuedReply.id,
        ...steerItems.map((item) => item.id),
      ]);
      expect(projection?.turnItems.map((item) => item.id)).toContain(queuedReply.id);
    });

    it("keeps a running run's item when the window starts after its earlier items", () => {
      // The bounded window begins inside run 3; run 2 started and kept going,
      // but none of its rows made it into the window.
      const runningRun = { ...queuedRun, status: "running" } as const;
      const steerItems = [
        runItem("item-steer-user", steerRunId, 3_000_001),
        runItem("item-steer-reply", steerRunId, 3_000_002),
      ];
      const projection = windowOf([run, runningRun, steerRun], steerItems);
      const reply = runItem("item-running-reply", queuedRunId, 2_000_003);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(reply), {
        partialTimeline: true,
        latestLocalTurnOrdinal: 3_000_002,
      });

      expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
        reply.id,
        ...steerItems.map((item) => item.id),
      ]);
    });

    it.each([
      { name: "keeps an item of a run already in the window", itemRunId: steerRunId, kept: true },
      { name: "drops an item of a finished run outside the window", itemRunId: runId, kept: false },
    ])("$name that arrives below the watermark", ({ itemRunId, kept }) => {
      const first = runItem("item-first", steerRunId, 3_000_001);
      const later = runItem("item-later", steerRunId, 3_000_003);
      const late = runItem("item-late", itemRunId, 3_000_002);
      const projection = windowOf([run, steerRun], [first, later]);

      const next = applyOrchestrationV2ProjectionEvent(projection, itemEvent(late), {
        partialTimeline: true,
        latestLocalTurnOrdinal: later.ordinal,
      });
      if (kept) {
        expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
          first.id,
          late.id,
          later.id,
        ]);
      } else {
        expect(next).toBe(projection);
      }
    });
  });

  it("removes only hidden local items while preserving inherited rows", () => {
    const inherited = commandItem("item-inherited");
    const local = commandItem("item-local");
    const inheritedRow = {
      position: 0,
      visibility: "inherited" as const,
      sourceThreadId: ThreadId.make("thread-source"),
      sourceItemId: inherited.id,
      item: inherited,
    };
    const localRow = {
      position: 1,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: local.id,
      item: local,
    };
    const projection = {
      ...emptyProjection,
      runs: [run],
      turnItems: [local],
      visibleTurnItems: [inheritedRow, localRow],
    };
    const event = {
      id: "event-run-rollback",
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "rolled_back" },
    } as OrchestrationV2DomainEvent;

    const next = applyOrchestrationV2ProjectionEvent(projection, event);
    expect(next?.visibleTurnItems).toEqual([inheritedRow]);
    expect(next?.visibleTurnItems[0]).toBe(inheritedRow);
  });
});

it("does not scan every row against every run for a streaming item update", () => {
  let runReads = 0;
  const runs = Array.from({ length: 100 }, (_, index) => ({
    ...run,
    get id() {
      runReads++;
      return RunId.make(`run-${index}`);
    },
  }));
  const items = Array.from({ length: 1000 }, (_, index) =>
    commandItem(`item-${index}`, "before", index),
  );
  const projection = {
    ...emptyProjection,
    runs,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const payload = commandItem("item-999", "after", 999);
  const next = applyOrchestrationV2ProjectionEvent(projection, {
    id: "stream-update",
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  } as OrchestrationV2DomainEvent);
  expect(next?.visibleTurnItems.at(-1)?.item).toBe(payload);
  expect(next?.visibleTurnItems[0]).toBe(projection.visibleTurnItems[0]);
  expect(runReads).toBeLessThanOrEqual(100);
});

it("describes a same-position replacement without retaining previous snapshots", () => {
  const first = commandItem("first", "before", 1);
  const second = commandItem("second", "before", 2);
  const projection = {
    ...emptyProjection,
    turnItems: [first, second],
    visibleTurnItems: [first, second].map((item, position) => ({
      item,
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  };
  const revision = visibleTurnItemsRevision(projection.visibleTurnItems);
  const update = (payload: OrchestrationV2TurnItem) =>
    applyOrchestrationV2ProjectionEvent(projection, {
      id: "update",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent)!;
  const next = update({ ...second, output: "after" });
  expect(visibleTurnItemsRevision(next.visibleTurnItems)).toMatchObject({
    previousRevision: revision.revision,
    index: 1,
  });
  expect(next.visibleTurnItems[0]).toBe(projection.visibleTurnItems[0]);
  expect(projection.visibleTurnItems[1]?.item).toBe(second);
  const reordered = update({ ...second, ordinal: 0 });
  expect(reordered.visibleTurnItems.map((row) => row.sourceItemId)).toEqual([second.id, first.id]);
  expect(visibleTurnItemsRevision(reordered.visibleTurnItems).previousRevision).toBeNull();
});

it("restores deduped bodies from the records it already holds, also in a partial timeline", () => {
  const messageId = MessageId.make("message-deduped");
  const subagentId = NodeId.make("node-deduped");
  const reply = {
    ...commandItem("item-reply", "", 400),
    type: "assistant_message",
    messageId,
    text: "the full reply",
    streaming: false,
  } as unknown as OrchestrationV2TurnItem;
  const subagent = {
    id: subagentId,
    threadId,
    runId,
    parentNodeId: NodeId.make("node-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "the task brief",
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } as OrchestrationV2ThreadProjection["subagents"][number];
  const projection = {
    ...emptyProjection,
    runs: [run],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "the full reply",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    ],
    subagents: [subagent],
  } as OrchestrationV2ThreadProjection;
  const event = (type: string, payload: unknown) =>
    ({
      id: `event-${type}`,
      type,
      threadId,
      runId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;

  for (const options of [undefined, { partialTimeline: true, latestLocalTurnOrdinal: 300 }]) {
    const withReply = applyOrchestrationV2ProjectionEvent(
      projection,
      event("turn-item.updated", { ...reply, text: "", textOmitted: true }),
      options,
    );
    expect(withReply?.turnItems).toEqual([reply]);
    expect(withReply?.visibleTurnItems.map((row) => row.item)).toEqual([reply]);
  }
  const progressed = applyOrchestrationV2ProjectionEvent(
    projection,
    event("subagent.updated", { ...subagent, prompt: "", promptOmitted: true, progress: "step 2" }),
  );
  expect(progressed?.subagents).toEqual([{ ...subagent, progress: "step 2" }]);
  expect(findProjectedSubagent(progressed?.subagents, subagent.id)?.progress).toBe("step 2");
  expect(findProjectedSubagent(projection.subagents, subagent.id)).toBe(subagent);
  const anotherSubagent = { ...subagent, id: NodeId.make("second-subagent") };
  expect(findProjectedSubagent(progressed?.subagents, anotherSubagent.id)).toBeUndefined();
  const appended = applyOrchestrationV2ProjectionEvent(
    progressed!,
    event("subagent.updated", anotherSubagent),
  );
  expect(findProjectedSubagent(appended?.subagents, anotherSubagent.id)).toEqual(anotherSubagent);
});

it("drops subagents another chat took over when their move notice arrives", () => {
  const moved = NodeId.make("node-moved");
  const kept = NodeId.make("node-kept");
  const task = (id: NodeId) =>
    ({
      id,
      threadId,
      runId,
      parentNodeId: NodeId.make("node-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "brief",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    }) as OrchestrationV2ThreadProjection["subagents"][number];
  const card = (id: NodeId, ordinal: number) =>
    ({
      ...commandItem(`card-${id}`, "", ordinal),
      type: "subagent",
      subagentId: id,
      origin: "app_owned",
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "brief",
      result: null,
    }) as unknown as OrchestrationV2TurnItem;
  const event = (type: string, payload: unknown) =>
    ({
      id: `event-${type}`,
      type,
      threadId,
      occurredAt: now,
      payload,
    }) as OrchestrationV2DomainEvent;
  let projection: OrchestrationV2ThreadProjection | null = {
    ...emptyProjection,
    runs: [run],
    subagents: [task(moved), task(kept)],
  };
  for (const item of [card(moved, 1), card(kept, 2)])
    projection = applyOrchestrationV2ProjectionEvent(projection, event("turn-item.updated", item));
  const notice = {
    ...commandItem("notice-moved", "", 3),
    type: "system_notice",
    runId: null,
    message: "Moved 1 subagent to “Lead”.",
    movedSubagents: { threadId: ThreadId.make("thread-lead"), taskIds: [moved] },
  } as unknown as OrchestrationV2TurnItem;

  const next = applyOrchestrationV2ProjectionEvent(projection, event("turn-item.updated", notice));

  expect(next?.subagents.map((row) => row.id)).toEqual([kept]);
  expect(next?.visibleTurnItems.map((row) => row.item.id)).toEqual([
    TurnItemId.make(`card-${kept}`),
    TurnItemId.make("notice-moved"),
  ]);
  expect(
    next?.turnItems.some((item) => item.type === "subagent" && item.subagentId === moved),
  ).toBe(false);
});

describe("provider-thread.updated", () => {
  const providerThread = (
    id: string,
    overrides: Partial<OrchestrationV2ProviderThread> = {},
  ): OrchestrationV2ProviderThread =>
    ({
      id: ProviderThreadId.make(id),
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    }) as OrchestrationV2ProviderThread;
  const apply = (payload: unknown) =>
    applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-provider-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload,
    } as OrchestrationV2DomainEvent);

  it("moves the thread's active provider thread to the new one", () => {
    // The shell already knows the old thread, as it would after a provider switch.
    const projection = applyOrchestrationV2ProjectionEvent(emptyProjection, {
      id: "event-previous-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-previous"),
    } as OrchestrationV2DomainEvent);
    expect(projection?.thread.activeProviderThreadId).toBe(
      ProviderThreadId.make("provider-thread-previous"),
    );

    const next = applyOrchestrationV2ProjectionEvent(projection, {
      id: "event-next-thread",
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread("provider-thread-next"),
    } as OrchestrationV2DomainEvent);
    expect(next?.thread.activeProviderThreadId).toBe(ProviderThreadId.make("provider-thread-next"));
  });

  it("keeps the active provider thread for queued placeholders and other threads", () => {
    const queued = apply(
      providerThread("provider-thread-queued", {
        status: "not_loaded",
        firstRunOrdinal: null,
        providerSessionId: null,
      }),
    );
    expect(queued?.thread.activeProviderThreadId).toBeNull();

    const foreign = apply(
      providerThread("provider-thread-foreign", { appThreadId: ThreadId.make("other-thread") }),
    );
    expect(foreign?.thread.activeProviderThreadId).toBeNull();
    expect(foreign?.providerThreads.map((thread) => thread.id)).toEqual([
      ProviderThreadId.make("provider-thread-foreign"),
    ]);
  });

  it("preserves exact entity indices and visibleTurnItems order across >24 appends, updates, and run completion", () => {
    let proj: OrchestrationV2ThreadProjection = {
      ...emptyProjection,
      runs: [{ ...run, status: "running", completedAt: null }],
    };
    // Append 35 items (crossing the 24-deep index overlay compaction threshold)
    for (let i = 1; i <= 35; i++) {
      proj = applyOrchestrationV2ProjectionEvent(proj, {
        id: `ev-append-${i}`,
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: commandItem(`cmd-${i}`, `out-${i}`, i * 2),
      } as OrchestrationV2DomainEvent)!;
    }
    expect(proj.turnItems).toHaveLength(35);
    expect(proj.visibleTurnItems.map((r) => r.position)).toEqual(
      Array.from({ length: 35 }, (_, i) => i),
    );
    // Update an item in the middle in place
    proj = applyOrchestrationV2ProjectionEvent(proj, {
      id: "ev-update-mid",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: commandItem("cmd-15", "updated-15", 30),
    } as OrchestrationV2DomainEvent)!;
    expect(proj.turnItems[14]).toMatchObject({ id: "cmd-15", output: "updated-15" });
    expect(proj.visibleTurnItems[14]?.item).toMatchObject({ id: "cmd-15", output: "updated-15" });

    // Insert an out-of-order ordinal item (must trigger sorted insertion and renumber)
    proj = applyOrchestrationV2ProjectionEvent(proj, {
      id: "ev-insert-ooo",
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: commandItem("cmd-between", "between", 5),
    } as OrchestrationV2DomainEvent)!;
    expect(proj.visibleTurnItems[2]?.sourceItemId).toBe(TurnItemId.make("cmd-between"));
    expect(proj.visibleTurnItems.map((r) => r.position)).toEqual(
      Array.from({ length: 36 }, (_, i) => i),
    );

    // Completing the run keeps visibleTurnItems by reference without rescanning
    const beforeComplete = proj.visibleTurnItems;
    proj = applyOrchestrationV2ProjectionEvent(proj, {
      id: "ev-run-complete",
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    } as OrchestrationV2DomainEvent)!;
    expect(proj.visibleTurnItems).toBe(beforeComplete);

    // Rolling back the run still hides its items
    proj = applyOrchestrationV2ProjectionEvent(proj, {
      id: "ev-run-rollback",
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...run, status: "rolled_back", completedAt: now },
    } as OrchestrationV2DomainEvent)!;
    expect(proj.visibleTurnItems).toHaveLength(0);
  });
});
