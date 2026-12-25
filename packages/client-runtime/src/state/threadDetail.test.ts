import {
  EventId,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  ThreadId,
  RunId,
  MessageId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";
import { v2Projection, v2Now } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_THREAD_HISTORY_META } from "./threadHistoryMerge.ts";
import { createEnvironmentThreadDetailAtoms, resolveLatestForkTarget } from "./threadDetail.ts";
import type { EnvironmentThreadState } from "./threads.ts";

const ref: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-detail"),
  threadId: ThreadId.make(v2Projection.thread.id),
};

function threadState(
  partial: Pick<EnvironmentThreadState, "data" | "status" | "error"> &
    Partial<Pick<EnvironmentThreadState, "history">>,
): EnvironmentThreadState {
  return { ...partial, history: partial.history ?? EMPTY_THREAD_HISTORY_META };
}

describe("createEnvironmentThreadDetailAtoms", () => {
  it("adds environment scope while preserving the pristine projection", () => {
    const initial: AsyncResult.AsyncResult<EnvironmentThreadState, never> = AsyncResult.success(
      threadState({
        data: Option.some(v2Projection),
        status: "cached",
        error: Option.none(),
      }),
    );
    const sourceAtom = Atom.make(initial);
    const details = createEnvironmentThreadDetailAtoms(() => sourceAtom);
    const registry = AtomRegistry.make();

    const thread = registry.get(details.threadAtom(ref));
    expect(thread).toEqual({ environmentId: ref.environmentId, projection: v2Projection });
    expect(thread?.projection).toBe(v2Projection);
    expect(registry.get(details.visibleTurnItemsAtom(ref))).toBe(v2Projection.visibleTurnItems);
    expect(registry.get(details.statusAtom(ref))).toBe("cached");
    expect(registry.get(details.historyAtom(ref))).toBe(EMPTY_THREAD_HISTORY_META);

    registry.set(
      sourceAtom,
      AsyncResult.success(
        threadState({
          data: Option.some(v2Projection),
          status: "synchronizing",
          error: Option.none(),
        }),
      ),
    );

    expect(registry.get(details.threadAtom(ref))).toBe(thread);
    expect(registry.get(details.statusAtom(ref))).toBe("synchronizing");

    const progressiveHistory = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "cursor-1",
      hasMoreHistory: true,
    };
    registry.set(
      sourceAtom,
      AsyncResult.success(
        threadState({
          data: Option.some(v2Projection),
          status: "live",
          error: Option.some("Stream interrupted."),
          history: progressiveHistory,
        }),
      ),
    );

    expect(registry.get(details.threadAtom(ref))).toBe(thread);
    expect(registry.get(details.visibleTurnItemsAtom(ref))).toBe(v2Projection.visibleTurnItems);
    expect(registry.get(details.statusAtom(ref))).toBe("live");
    expect(registry.get(details.errorAtom(ref))).toBe("Stream interrupted.");
    expect(registry.get(details.historyAtom(ref))).toBe(progressiveHistory);

    registry.set(
      sourceAtom,
      AsyncResult.success(
        threadState({
          data: Option.none(),
          status: "deleted",
          error: Option.none(),
        }),
      ),
    );

    expect(registry.get(details.threadAtom(ref))).toBeNull();
    expect(registry.get(details.visibleTurnItemsAtom(ref))).toEqual([]);
    expect(registry.get(details.statusAtom(ref))).toBe("deleted");
    expect(registry.get(details.errorAtom(ref))).toBeNull();
    expect(registry.get(details.historyAtom(ref))).toBe(EMPTY_THREAD_HISTORY_META);
    registry.dispose();
  });
});

it("does not notify queue consumers for streaming text or execution nodes", () => {
  const projection = {
    ...v2Projection,
    runs: [
      {
        id: RunId.make("queued-run"),
        threadId: v2Projection.thread.id,
        ordinal: 1,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("queued-message"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued" as const,
        requestedAt: v2Now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
  };
  const source = Atom.make(
    AsyncResult.success(
      threadState({ data: Option.some(projection), status: "live", error: Option.none() }),
    ),
  );
  const details = createEnvironmentThreadDetailAtoms(() => source);
  const registry = AtomRegistry.make();
  const dispose = registry.mount(details.queueWorkflowAtom(ref));
  const before = registry.get(details.queueWorkflowAtom(ref));
  const disposeCount = registry.mount(details.queuedCountAtom(ref));
  expect(registry.get(details.queuedCountAtom(ref))).toBe(1);
  const reply = {
    id: MessageId.make("reply"),
    threadId: ref.threadId,
    runId: null,
    nodeId: null,
    role: "assistant" as const,
    createdBy: "agent" as const,
    creationSource: "web" as const,
    text: "Working",
    attachments: [],
    streaming: true,
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  let live: OrchestrationV2ThreadProjection = projection;
  const publish = (payload: OrchestrationV2ThreadProjection["messages"][number]) => {
    live = applyOrchestrationV2ProjectionEvent(live, {
      id: EventId.make("message-" + payload.text),
      type: "message.updated",
      threadId: ref.threadId,
      occurredAt: v2Now,
      payload,
    })!;
    registry.set(
      source,
      AsyncResult.success(
        threadState({ data: Option.some(live), status: "live", error: Option.none() }),
      ),
    );
    return registry.get(details.queueWorkflowAtom(ref));
  };
  expect(before?.queuedRuns[0]?.awaitingMessage).toBe(true);
  expect(publish(reply)).toBe(before);
  const queued = {
    ...reply,
    id: projection.runs[0]!.userMessageId,
    role: "user" as const,
    createdBy: "user" as const,
    text: "First",
    streaming: false,
  };
  const delivered = publish(queued);
  expect(delivered?.queuedRuns[0]?.text).toBe("First");
  expect(publish({ ...reply, text: "Working on it" })).toBe(delivered);
  const edited = publish({ ...queued, text: "Edited" });
  expect(edited?.queuedRuns[0]?.text).toBe("Edited");
  expect(publish({ ...queued, createdBy: "agent" })?.queuedRuns).toEqual([]);
  expect(registry.get(details.queuedCountAtom(ref))).toBe(0);
  const restored = publish(queued);
  expect(registry.get(details.queuedCountAtom(ref))).toBe(1);
  registry.set(
    source,
    AsyncResult.success(
      threadState({
        data: Option.some({
          ...live,
          nodes: [...v2Projection.nodes],
          turnItems: [...v2Projection.turnItems],
        }),
        status: "live",
        error: Option.none(),
      }),
    ),
  );
  expect(registry.get(details.queueWorkflowAtom(ref))).toBe(restored);
  expect(registry.get(details.queuedCountAtom(ref))).toBe(1);
  registry.set(
    source,
    AsyncResult.success(
      threadState({ data: Option.none(), status: "deleted", error: Option.none() }),
    ),
  );
  expect(registry.get(details.queueWorkflowAtom(ref))).toBeNull();
  expect(registry.get(details.queuedCountAtom(ref))).toBe(0);
  disposeCount();
  dispose();
  registry.dispose();
});

it("does not notify the agents pill for unrelated projection updates", () => {
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [
      {
        id: RunId.make("active-run"),
        threadId: v2Projection.thread.id,
        ordinal: 1,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    subagents: [
      {
        id: NodeId.make("subagent-1"),
        threadId: v2Projection.thread.id,
        runId: RunId.make("active-run"),
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: v2Projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: ThreadId.make("thread-child"),
        nativeTaskRef: null,
        prompt: "Do the thing",
        title: "Worker",
        model: null,
        status: "running",
        result: null,
        startedAt: v2Now,
        completedAt: null,
        updatedAt: v2Now,
      },
    ],
  };
  const source = Atom.make(
    AsyncResult.success(
      threadState({ data: Option.some(projection), status: "live", error: Option.none() }),
    ),
  );
  const details = createEnvironmentThreadDetailAtoms(() => source);
  const registry = AtomRegistry.make();
  const dispose = registry.mount(details.turnSubagentsAtom(ref));
  const before = registry.get(details.turnSubagentsAtom(ref));
  expect(before?.liveCount).toBe(1);
  registry.set(
    source,
    AsyncResult.success(
      threadState({
        data: Option.some({ ...projection, turnItems: [...v2Projection.turnItems] }),
        status: "live",
        error: Option.none(),
      }),
    ),
  );
  expect(registry.get(details.turnSubagentsAtom(ref))).toBe(before);
  dispose();
  registry.dispose();
});

it("keeps worktree and pending requests stable during output updates, then reflects resolution", () => {
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    thread: { ...v2Projection.thread, worktreePath: "/workspace/task" },
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("approval"),
        nodeId: NodeId.make("approval-node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Provider exited" },
        createdAt: v2Now,
        resolvedAt: null,
      },
    ],
  };
  const source = Atom.make(
    AsyncResult.success(
      threadState({ data: Option.some(projection), status: "live", error: Option.none() }),
    ),
  );
  const details = createEnvironmentThreadDetailAtoms(() => source);
  const registry = AtomRegistry.make();
  const dispose = registry.mount(details.pendingRequestsAtom(ref));
  const before = registry.get(details.pendingRequestsAtom(ref));
  expect(before?.approvals).toHaveLength(1);
  const streaming: OrchestrationV2ThreadProjection = {
    ...projection,
    turnItems: [
      {
        id: TurnItemId.make("output"),
        threadId: projection.thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: v2Now,
        completedAt: null,
        updatedAt: v2Now,
        type: "command_execution",
        input: "pwd",
        output: "new output",
        exitCode: undefined,
      },
    ],
  };
  registry.set(
    source,
    AsyncResult.success(
      threadState({ data: Option.some(streaming), status: "live", error: Option.none() }),
    ),
  );
  expect(registry.get(details.pendingRequestsAtom(ref))).toBe(before);
  expect(registry.get(details.worktreePathAtom(ref))).toBe("/workspace/task");
  let reads = 0;
  const output = streaming.turnItems[0]!;
  if (output.type !== "command_execution") throw new Error("Expected output");
  const approval = {
    ...output,
    id: TurnItemId.make("approval-item"),
    requestId: projection.runtimeRequests[0]!.id,
    requestKind: "command" as const,
    get type(): "approval_request" {
      reads++;
      return "approval_request";
    },
    prompt: "Allow this command?",
  };
  let live = { ...streaming, turnItems: [approval, output] } as OrchestrationV2ThreadProjection;
  const publish = () => {
    registry.set(
      source,
      AsyncResult.success(
        threadState({ data: Option.some(live), status: "live", error: Option.none() }),
      ),
    );
    return registry.get(details.pendingRequestsAtom(ref));
  };
  const withPrompt = publish();
  expect(withPrompt?.approvals[0]?.detail).toBe(approval.prompt);
  const updateItem = (payload: OrchestrationV2ThreadProjection["turnItems"][number]) => {
    live = applyOrchestrationV2ProjectionEvent(live, {
      id: EventId.make("item-" + payload.id),
      type: "turn-item.updated",
      threadId: ref.threadId,
      occurredAt: v2Now,
      payload,
    })!;
  };
  updateItem({ ...output, output: "text" });
  updateItem({ ...output, output: "more text" });
  reads = 0;
  expect(publish()).toBe(withPrompt);
  expect(reads).toBe(0);
  updateItem({ ...approval, updatedAt: DateTime.add(v2Now, { minutes: 5 }) });
  expect(publish()).toBe(withPrompt);
  updateItem({ ...approval, prompt: "Updated question" });
  expect(publish()?.approvals[0]?.detail).toBe("Updated question");
  updateItem({ ...output, id: approval.id });
  expect(publish()?.approvals[0]?.detail).toBeUndefined();
  registry.set(
    source,
    AsyncResult.success(
      threadState({
        data: Option.some({
          ...streaming,
          thread: { ...projection.thread, worktreePath: "/workspace/moved" },
          runtimeRequests: projection.runtimeRequests.map((request) => ({
            ...request,
            status: "resolved",
            resolvedAt: v2Now,
          })),
        }),
        status: "live",
        error: Option.none(),
      }),
    ),
  );
  expect(registry.get(details.pendingRequestsAtom(ref))?.approvals).toEqual([]);
  expect(registry.get(details.worktreePathAtom(ref))).toBe("/workspace/moved");
  dispose();
  registry.dispose();
});

it("updates queue workflow when a stop interrupt request lands in turnItems without changing runs", () => {
  const activeRunId = RunId.make("active-run");
  const base: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [
      {
        id: activeRunId,
        threadId: v2Projection.thread.id,
        ordinal: 1,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message-1"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
  };
  const source = Atom.make(
    AsyncResult.success(
      threadState({ data: Option.some(base), status: "live", error: Option.none() }),
    ),
  );
  const details = createEnvironmentThreadDetailAtoms(() => source);
  const registry = AtomRegistry.make();
  const dispose = registry.mount(details.queueWorkflowAtom(ref));

  const before = registry.get(details.queueWorkflowAtom(ref));
  expect(before?.canSendSteer).toBe(true);

  let checks = 0;
  const retained = {
    id: TurnItemId.make("prior"),
    threadId: base.thread.id,
    get runId() {
      checks++;
      return activeRunId;
    },
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    type: "command_execution" as const,
    input: "pwd",
    output: "",
    exitCode: 0,
  };
  const initial = { ...base, turnItems: [retained] };
  registry.set(
    source,
    AsyncResult.success(
      threadState({ data: Option.some(initial), status: "live", error: Option.none() }),
    ),
  );
  expect(registry.get(details.queueWorkflowAtom(ref))).toBe(before);
  const streamed = applyOrchestrationV2ProjectionEvent(initial, {
    id: EventId.make("delta"),
    type: "turn-item.updated",
    threadId: base.thread.id,
    occurredAt: v2Now,
    payload: { ...retained, id: TurnItemId.make("streaming"), ordinal: 2, output: "new" },
  })!;
  checks = 0;
  registry.set(
    source,
    AsyncResult.success(
      threadState({ data: Option.some(streamed), status: "live", error: Option.none() }),
    ),
  );
  expect(registry.get(details.queueWorkflowAtom(ref))).toBe(before);
  expect(checks).toBe(0);

  // Account-move interrupts must not disable steering or trigger spurious recomputations.
  registry.set(
    source,
    AsyncResult.success(
      threadState({
        data: Option.some({
          ...base,
          turnItems: [
            ...base.turnItems,
            {
              id: TurnItemId.make("account-move-interrupt"),
              threadId: base.thread.id,
              runId: activeRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: v2Now,
              completedAt: v2Now,
              updatedAt: v2Now,
              type: "run_interrupt_request",
              forAccountMove: true,
              message: "Moving account",
            },
          ],
        }),
        status: "live",
        error: Option.none(),
      }),
    ),
  );
  expect(registry.get(details.queueWorkflowAtom(ref))).toBe(before);

  // A user stop request arrives in turnItems while the run is still "running".
  registry.set(
    source,
    AsyncResult.success(
      threadState({
        data: Option.some({
          ...base,
          turnItems: [
            ...base.turnItems,
            {
              id: TurnItemId.make("user-stop-interrupt"),
              threadId: base.thread.id,
              runId: activeRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: null,
              startedAt: v2Now,
              completedAt: v2Now,
              updatedAt: v2Now,
              type: "run_interrupt_request",
              message: "Stopping turn",
            },
          ],
        }),
        status: "live",
        error: Option.none(),
      }),
    ),
  );
  const afterStop = registry.get(details.queueWorkflowAtom(ref));
  expect(afterStop?.canSendSteer).toBe(false);
  expect(afterStop?.canPromoteToSteer).toBe(false);
  expect(afterStop?.canSendNow).toBe(false);
  dispose();
  registry.dispose();
});

describe("latestForkTargetAtom and resolveLatestForkTarget", () => {
  const forkCapabilities = (input?: {
    nativeFork?: boolean;
    handoff?: boolean;
  }): OrchestrationV2ProviderCapabilities =>
    ({
      turns: {
        supportsQueuedMessages: false,
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
      },
      identity: {
        nativeThreadIds: input?.nativeFork ? "strong" : "none",
        nativeTurnIds: "none",
        nativeItemIds: "none",
        nativeRequestIds: "none",
      },
      threads: {
        canCreateEmptyThread: true,
        canReadThreadSnapshot: true,
        canRollbackThread: false,
        canForkThread: input?.nativeFork ?? false,
        canForkFromTurn: input?.nativeFork ?? false,
        canForkFromSubagentThread: false,
        exposesNativeThreadTitle: false,
      },
      context: {
        acceptsSystemContext: false,
        acceptsDeveloperContext: false,
        acceptsSyntheticUserContext: false,
        canGenerateSummaries: false,
        canConsumeHandoffSummaries: false,
        supportsDeltaHandoff: false,
        supportsFullThreadHandoff: input?.handoff ?? false,
      },
    }) as unknown as OrchestrationV2ProviderCapabilities;

  const makeReply = (input: {
    id: string;
    threadId?: ThreadId;
    runId: string;
    ordinal: number;
    providerThreadId?: ProviderThreadId | null;
    status?: "completed" | "running";
  }) => {
    const threadId = input.threadId ?? ref.threadId;
    const itemId = TurnItemId.make(input.id);
    const item = {
      id: itemId,
      threadId,
      runId: RunId.make(input.runId),
      nodeId: null,
      providerThreadId: input.providerThreadId ?? null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: input.status ?? "completed",
      title: null,
      startedAt: v2Now,
      completedAt: input.status === "running" ? null : v2Now,
      updatedAt: v2Now,
      type: "assistant_message" as const,
      messageId: MessageId.make(`msg-${input.id}`),
      text: "Hello",
      streaming: input.status === "running",
    };
    return {
      sourceThreadId: threadId,
      sourceItemId: itemId,
      position: input.ordinal,
      visibility: "local" as const,
      item,
    };
  };

  const makeSession = (
    id: ProviderSessionId,
    driver: string,
    capabilities: OrchestrationV2ProviderCapabilities,
  ) =>
    ({
      id,
      driver: ProviderDriverKind.make(driver),
      providerInstanceId: v2Projection.thread.providerInstanceId,
      cwd: "/tmp/repo",
      model: "claude-sonnet-4",
      status: "ready" as const,
      capabilities,
      createdAt: v2Now,
      updatedAt: v2Now,
      lastError: null,
    }) as unknown as OrchestrationV2ThreadProjection["providerSessions"][number];

  const makeProviderThread = (
    id: ProviderThreadId,
    appThreadId: ThreadId,
    providerSessionId: ProviderSessionId,
  ) =>
    ({
      id,
      appThreadId,
      providerInstanceId: v2Projection.thread.providerInstanceId,
      providerSessionId,
      nativeThreadRef: null,
      parentProviderThreadId: null,
      status: "ready" as const,
      createdAt: v2Now,
      updatedAt: v2Now,
    }) as unknown as OrchestrationV2ThreadProjection["providerThreads"][number];

  it("returns the latest completed reply only when its provider session can fork", () => {
    const providerSessionId = ProviderSessionId.make("sess-1");
    const providerThreadId = ProviderThreadId.make("pt-1");
    const oldReply = makeReply({ id: "old", runId: "run-old", ordinal: 1 });
    const latestReply = makeReply({
      id: "latest",
      runId: "run-latest",
      ordinal: 2,
      providerThreadId,
    });
    const streamingReply = makeReply({
      id: "streaming",
      runId: "run-stream",
      ordinal: 3,
      status: "running",
    });

    const baseWithSession = (
      capabilities: OrchestrationV2ProviderCapabilities,
    ): OrchestrationV2ThreadProjection => ({
      ...v2Projection,
      providerSessions: [makeSession(providerSessionId, "claudeAgent", capabilities)],
      providerThreads: [
        makeProviderThread(providerThreadId, v2Projection.thread.id, providerSessionId),
      ],
      visibleTurnItems: [oldReply, latestReply, streamingReply],
    });

    const source = Atom.make(
      AsyncResult.success(
        threadState({
          data: Option.some(baseWithSession(forkCapabilities({ nativeFork: true }))),
          status: "live",
          error: Option.none(),
        }),
      ),
    );
    const details = createEnvironmentThreadDetailAtoms(() => source);
    const registry = AtomRegistry.make();

    expect(registry.get(details.latestForkTargetAtom(ref))).toEqual({
      kind: "fork",
      sourceThreadId: ref.threadId,
      runId: RunId.make("run-latest"),
    });

    // When the latest completed reply cannot fork, never fall back to an older reply.
    registry.set(
      source,
      AsyncResult.success(
        threadState({
          data: Option.some(
            baseWithSession(forkCapabilities({ nativeFork: false, handoff: false })),
          ),
          status: "live",
          error: Option.none(),
        }),
      ),
    );
    expect(registry.get(details.latestForkTargetAtom(ref))).toBeNull();
    registry.dispose();
  });

  it("loads earlier history pages until a forkable reply is found, and stops if stalled", async () => {
    const reply = makeReply({ id: "earlier", runId: "run-earlier", ordinal: 1 });
    const source = Atom.make(
      AsyncResult.success(
        threadState({
          data: Option.some({ ...v2Projection, visibleTurnItems: [] }),
          status: "live",
          error: Option.none(),
          history: {
            ...EMPTY_THREAD_HISTORY_META,
            hasMoreHistory: true,
            historyCursor: "cursor-1",
          },
        }),
      ),
    );
    const details = createEnvironmentThreadDetailAtoms(() => source);
    const registry = AtomRegistry.make();
    const targetAtom = details.latestForkTargetAtom(ref);

    expect(registry.get(targetAtom)).toEqual({
      kind: "load-earlier",
      cursor: "cursor-1",
      environmentId: ref.environmentId,
      threadId: ref.threadId,
    });

    // Loading a page that reveals a completed reply resolves to that fork target.
    const resolved = await resolveLatestForkTarget(registry, targetAtom, async () => {
      registry.set(
        source,
        AsyncResult.success(
          threadState({
            data: Option.some({ ...v2Projection, visibleTurnItems: [reply] }),
            status: "live",
            error: Option.none(),
            history: EMPTY_THREAD_HISTORY_META,
          }),
        ),
      );
      return { _tag: "loaded" };
    });
    expect(resolved).toEqual({
      kind: "fork",
      sourceThreadId: ref.threadId,
      runId: RunId.make("run-earlier"),
    });

    // A stalled cursor terminates cleanly with null.
    registry.set(
      source,
      AsyncResult.success(
        threadState({
          data: Option.some({ ...v2Projection, visibleTurnItems: [] }),
          status: "live",
          error: Option.none(),
          history: {
            ...EMPTY_THREAD_HISTORY_META,
            hasMoreHistory: true,
            historyCursor: "cursor-stalled",
          },
        }),
      ),
    );
    const stalled = await resolveLatestForkTarget(registry, targetAtom, async () => ({
      _tag: "loaded",
    }));
    expect(stalled).toBeNull();
    registry.dispose();
  });

  it("checks provider session capabilities on the source thread for inherited replies", () => {
    const sourceThreadId = ThreadId.make("parent-thread");
    const providerSessionId = ProviderSessionId.make("parent-sess");
    const providerThreadId = ProviderThreadId.make("parent-pt");
    const inherited = makeReply({
      id: "inherited-reply",
      threadId: sourceThreadId,
      runId: "run-parent",
      ordinal: 1,
      providerThreadId,
    });
    const childProjection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      visibleTurnItems: [{ ...inherited, visibility: "inherited" as const }],
    };
    const parentProjection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      thread: { ...v2Projection.thread, id: sourceThreadId },
      providerSessions: [
        makeSession(
          providerSessionId,
          "codex",
          forkCapabilities({ nativeFork: false, handoff: false }),
        ),
      ],
      providerThreads: [makeProviderThread(providerThreadId, sourceThreadId, providerSessionId)],
      turnItems: [inherited.item],
    };
    const childAtom = Atom.make(
      AsyncResult.success(
        threadState({ data: Option.some(childProjection), status: "live", error: Option.none() }),
      ),
    );
    const parentAtom = Atom.make(
      AsyncResult.success(
        threadState({ data: Option.some(parentProjection), status: "live", error: Option.none() }),
      ),
    );
    const details = createEnvironmentThreadDetailAtoms((_, threadId) =>
      threadId === sourceThreadId ? parentAtom : childAtom,
    );
    const registry = AtomRegistry.make();
    expect(registry.get(details.latestForkTargetAtom(ref))).toBeNull();
    registry.dispose();
  });
});
