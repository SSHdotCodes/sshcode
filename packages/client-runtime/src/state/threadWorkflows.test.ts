import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

import {
  canDetachThreadProviderSession,
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  queueHoldExplanation,
  getUserQueuedThreadRuns,
  resolveLatestMergeBackRun,
  threadSupportsProviderHandoff,
} from "./threadWorkflows.ts";

const capabilities = (input?: {
  readonly queued?: boolean;
  readonly steer?: boolean;
  readonly restartSteer?: boolean;
  readonly interrupt?: boolean;
  readonly nativeFork?: boolean;
  readonly portableFork?: boolean;
}) =>
  ({
    turns: {
      supportsQueuedMessages: input?.queued ?? false,
      supportsInterrupt: input?.interrupt ?? true,
      supportsActiveSteering: input?.steer ?? false,
      supportsSteeringByInterruptRestart: input?.restartSteer ?? false,
    },
    threads: {
      canForkThread: input?.nativeFork ?? false,
      canForkFromTurn: input?.nativeFork ?? false,
    },
    identity: { nativeThreadIds: input?.nativeFork ? "strong" : "none" },
    context: { supportsFullThreadHandoff: input?.portableFork ?? false },
  }) as never;

describe("thread workflows", () => {
  it("skips message history classification when no runs are queued", () => {
    let metadataReads = 0;
    const message = {
      id: "message",
      get delegatedCompletion() {
        metadataReads++;
        return undefined;
      },
    };
    const projection = {
      runs: [{ id: "active", status: "running", userMessageId: "message", ordinal: 1 }],
      messages: [message],
    } as never;

    expect(getUserQueuedThreadRuns(projection)).toEqual([]);
    expect(metadataReads).toBe(0);
  });

  it("allows a completed thread to switch providers after its session detaches", () => {
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "cursor", model: "grok-4.7" },
      },
      runs: [{ id: "run", status: "completed", providerThreadId: "provider-thread" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "cursor", nativeId: "agent-123", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        runs: [{ ...projection.runs[0]!, status: "running" }],
      }),
    ).toBe(false);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
      }),
    ).toBe(false);
  });

  it("lets a chat leave a provider that never managed to open it", () => {
    // A signed-out or missing agent fails before it has a native thread. Without this the
    // picker offered only that agent, so the chat could not continue anywhere.
    const projection = {
      thread: { id: "thread", activeProviderThreadId: "broken" },
      runs: [
        { id: "worked", status: "completed", providerThreadId: "earlier" },
        { id: "failed", status: "failed", providerThreadId: "broken" },
      ],
      providerSessions: [],
      providerThreads: [
        {
          id: "broken",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "never-opened",
          nativeThreadRef: null,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
  });

  it("allows an idle orphaned chat whose provider thread record is missing to switch providers", () => {
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread-gone",
        modelSelection: { instanceId: "removed_provider_legacy", model: "claude-3-5-sonnet" },
      },
      runs: [{ id: "run", status: "completed", providerThreadId: "provider-thread-gone" }],
      providerSessions: [],
      providerThreads: [],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
  });

  it("keeps an idle thread switchable after another account was picked but not yet used", () => {
    // The pick is saved on the thread at once; the provider thread still names the
    // account of the last turn until the next one starts.
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "claudeAgent_work", model: "claude-fable-5-2" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "claudeAgent",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "claudeAgent", nativeId: "session-1", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
  });

  it.each([
    { runId: "active", forAccountMove: false, canSteer: false },
    { runId: "older", forAccountMove: false, canSteer: true },
    { runId: "active", forAccountMove: true, canSteer: true },
  ])(
    "queues a send only when Stop reached this run ($runId, moving=$forAccountMove)",
    ({ runId, forAccountMove, canSteer }) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        runs: [{ id: "active", status: "running", activeAttemptId: null }],
        messages: [],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
        turnItems: [{ type: "run_interrupt_request", runId, forAccountMove }],
      } as unknown as OrchestrationV2ThreadProjection);
      expect(state.canSendSteer).toBe(canSteer);
    },
  );

  it.each([
    { driver: "acpRegistry", steer: false, interrupt: true, canPromote: false, canSendNow: true },
    { driver: "acpRegistry", steer: true, interrupt: true, canPromote: true, canSendNow: false },
    { driver: "antigravity", steer: false, interrupt: true, canPromote: true, canSendNow: false },
    { driver: "antigravity", steer: true, interrupt: true, canPromote: true, canSendNow: false },
    { driver: "antigravity", steer: false, interrupt: false, canPromote: false, canSendNow: false },
    {
      driver: "codex",
      steer: true,
      interrupt: true,
      canPromote: false,
      canSendNow: true,
      steeringUnavailable: true,
    },
  ])(
    "sorts queued messages and gates promotion for $driver (native=$steer, interrupt=$interrupt)",
    ({ driver, steer, interrupt, canPromote, canSendNow, steeringUnavailable }) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [
          {
            id: "active",
            status: "running",
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt-active",
            rootNodeId: "node-active",
            ordinal: 1,
          },
          { id: "later", status: "queued", userMessageId: "message-later", ordinal: 3 },
          {
            id: "first",
            status: "queued",
            userMessageId: "message-first",
            ordinal: 2,
            queuePosition: 1,
          },
        ],
        messages: [
          {
            id: "message-first",
            text: "First",
            attachments: [
              {
                type: "image",
                id: "attachment-first",
                name: "first.png",
                mimeType: "image/png",
                sizeBytes: 64,
              },
            ],
          },
          { id: "message-later", text: "Later" },
        ],
        providerTurns: [
          {
            id: "provider-turn-active",
            runAttemptId: "attempt-active",
            nodeId: "node-active",
            status: "running",
            steeringUnavailable,
          },
        ],
        providerThreads: [
          {
            id: "provider-thread",
            appThreadId: "thread",
            providerSessionId: "provider-session",
          },
        ],
        providerSessions: [
          {
            id: "provider-session",
            status: "running",
            driver,
            capabilities: capabilities({ queued: true, restartSteer: true, steer, interrupt }),
          },
        ],
      } as never);

      expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
        ["first", "First"],
        ["later", "Later"],
      ]);
      expect(state.queuedRuns.map(({ attachments }) => attachments.map(({ id }) => id))).toEqual([
        ["attachment-first"],
        [],
      ]);
      expect(state.activeRun?.id).toBe("active");
      expect(state.canReorder).toBe(true);
      expect(state.canPromoteToSteer).toBe(canPromote);
      expect(state.canSendSteer).toBe(canPromote);
      expect(state.canSendNow).toBe(canSendNow);
      if (steeringUnavailable !== undefined) expect(state.steeringUnavailableReason).toBeTruthy();
    },
  );

  it("can still reorder held messages after Restart agent drops the provider session", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        { id: "active", status: "interrupted", ordinal: 1 },
        { id: "a", status: "queued", userMessageId: "a", ordinal: 2, queueHeld: true },
        { id: "b", status: "queued", userMessageId: "b", ordinal: 3, queueHeld: true },
      ],
      messages: [
        { id: "a", text: "First" },
        { id: "b", text: "Second" },
      ],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);

    expect(state.canReorder).toBe(true);
    expect(state.canSendNow).toBe(false);
    expect(state.canPromoteToSteer).toBe(false);
  });

  it("keeps held messages visible and clears the hold when they leave the queue", () => {
    for (const status of ["queued", "cancelled", "starting"] as const) {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        runs: [{ id: "held", status, userMessageId: "message", ordinal: 1, queueHeld: true }],
        messages: [{ id: "message", text: "Saved message" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);
      expect(state.isHeld).toBe(status === "queued");
      expect(state.queuedRuns.map(({ text }) => text)).toEqual(
        status === "queued" ? ["Saved message"] : [],
      );
    }
  });

  it("explains a hold only when nothing in it waits for the user", () => {
    const held = (...reasons: Array<"background_work" | null>) =>
      queueHoldExplanation({
        isHeld: true,
        queuedRuns: reasons.map((kind) => ({
          run: { queueHeld: true, ...(kind ? { queueHoldReason: { kind } } : {}) },
        })),
      } as never);
    expect(held("background_work")).toBe("Starts when the earlier background work finishes.");
    expect(held("background_work", null)).toBeNull();
    expect(queueHoldExplanation({ isHeld: false, queuedRuns: [] })).toBeNull();
  });

  it("hides automatic completion delivery from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        {
          id: "provider-wake",
          status: "queued",
          userMessageId: "provider-wake",
          ordinal: 4,
          queuePosition: 3,
        },
        {
          id: "automatic",
          status: "queued",
          userMessageId: "message-automatic",
          ordinal: 2,
          queuePosition: 1,
        },
        {
          id: "visible",
          status: "queued",
          userMessageId: "message-visible",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        {
          id: "provider-wake",
          text: "Model-facing text",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
        },
        {
          id: "message-automatic",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "run:parent",
            taskIds: ["task:child"],
          },
        },
        { id: "message-visible", text: "Visible queued message" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["visible", "Visible queued message"],
    ]);
  });

  it("leaves messages other agents queued out of the user's queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        { id: "subagent", status: "queued", userMessageId: "m-agent", ordinal: 2, queueHeld: true },
        { id: "restart", status: "queued", userMessageId: "m-system", ordinal: 3 },
        { id: "mine", status: "queued", userMessageId: "m-user", ordinal: 4 },
      ],
      messages: [
        { id: "m-agent", text: "batch 2 is complete", createdBy: "agent" },
        { id: "m-system", text: "Continue after restart", createdBy: "system" },
        { id: "m-user", text: "also check the docs", createdBy: "user" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run }) => run.id)).toEqual(["mine"]);
    // Only the user's own held messages show the queue as held.
    expect(state.isHeld).toBe(false);
  });

  it("removes only the promoted head from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "promoted",
          status: "starting",
          userMessageId: "message-promoted",
          providerThreadId: "provider-thread",
          ordinal: 2,
          queuePosition: null,
        },
        {
          id: "still-queued",
          status: "queued",
          userMessageId: "message-still-queued",
          providerThreadId: "provider-thread",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        { id: "message-promoted", text: "Run now" },
        { id: "message-still-queued", text: "Wait longer" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.activeRun?.id).toBe("promoted");
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["still-queued", "Wait longer"],
    ]);
  });

  it.each(["preparing", "starting", "waiting"] as const)(
    "does not promote queued work into a %s run",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [
          {
            id: "active",
            status,
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt-active",
            ordinal: 1,
          },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
        ],
        messages: [{ id: "message", text: "Queued" }],
        providerTurns: [
          {
            id: "provider-turn-active",
            runAttemptId: "attempt-active",
            status: status === "waiting" ? "completed" : "starting",
          },
        ],
        providerThreads: [
          {
            id: "provider-thread",
            appThreadId: "thread",
            providerSessionId: "provider-session",
          },
        ],
        providerSessions: [
          {
            id: "provider-session",
            status: "running",
            capabilities: capabilities({ queued: true, steer: true }),
          },
        ],
      } as never);

      expect(state.canPromoteToSteer).toBe(false);
      expect(state.canSendSteer).toBe(status !== "waiting");
    },
  );

  it("does not promote queued work until the running provider turn is projected", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt-active",
          ordinal: 1,
        },
        { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
      ],
      messages: [{ id: "message", text: "Queued" }],
      providerTurns: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "provider-session",
        },
      ],
      providerSessions: [
        {
          id: "provider-session",
          status: "running",
          capabilities: capabilities({ queued: true, steer: true }),
        },
      ],
    } as never);

    expect(state.canPromoteToSteer).toBe(false);
    expect(state.canSendSteer).toBe(true);
  });

  it("does not expose known unsupported queue or fork actions", () => {
    const projection = {
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [{ id: "queued", status: "queued", userMessageId: "message", ordinal: 1 }],
      messages: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "provider-session",
        },
      ],
      providerSessions: [
        {
          id: "provider-session",
          status: "ready",
          capabilities: capabilities(),
        },
      ],
    } as never;
    const queue = deriveThreadQueueWorkflowState(projection);
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;

    expect(queue.canReorder).toBe(false);
    expect(queue.canPromoteToSteer).toBe(false);
    expect(canForkProjectedAssistantItem({ projectedItem, capabilities: capabilities() })).toBe(
      false,
    );
    expect(canDetachThreadProviderSession(projection)).toBe(true);
  });

  it("allows native, portable, and capability-unknown exact-run forks", () => {
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;

    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ nativeFork: true }),
      }),
    ).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ portableFork: true }),
      }),
    ).toBe(true);
    expect(canForkProjectedAssistantItem({ projectedItem })).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem: {
          item: { type: "assistant_message", runId: "run", status: "running" },
        } as never,
      }),
    ).toBe(false);
  });

  it("merges the newest provider-finished run while checkpoint capture is pending", () => {
    const projection = {
      runs: [
        { id: "newest-queued", status: "queued", ordinal: 3 },
        { id: "older-completed", status: "completed", ordinal: 1 },
        { id: "newest-finished", status: "waiting", ordinal: 2 },
      ],
    } as never;

    expect(resolveLatestMergeBackRun(projection)?.id).toBe("newest-finished");
  });

  it("does not let a stale completed run later in storage order hide the waiting checkpoint", () => {
    const projection = {
      runs: [
        { id: "newest-finished", status: "waiting", ordinal: 2 },
        { id: "older-completed", status: "completed", ordinal: 1 },
      ],
    } as never;

    expect(resolveLatestMergeBackRun(projection)?.id).toBe("newest-finished");
  });

  it.each(["preparing", "starting", "running"] as const)(
    "does not merge older history while a newer run is %s",
    (status) => {
      const projection = {
        runs: [
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newer-active", status, ordinal: 2 },
        ],
      } as never;

      expect(resolveLatestMergeBackRun(projection)).toBeNull();
    },
  );
});
