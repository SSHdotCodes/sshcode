import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type ModelSelection,
  NodeId,
  RunId,
  RunAttemptId,
  MessageId,
  EventId,
  TurnItemId,
  PlanId,
  type OrchestrationV2Run,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  makeSubagentChildThread,
  delegatedTaskProgress,
  subagentResultForRun,
  delegatedTaskResult,
  delegatedTaskResultRunIds,
  makeSubagentConversationArtifacts,
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";

import { emptyProjection } from "./ProjectionStore.ts";

const parentThreadId = ThreadId.make("thread:subagent-snoozed-parent");
const childThreadId = ThreadId.make("thread:subagent-awake-child");
const parentProviderInstanceId = ProviderInstanceId.make("codex");
const childProviderInstanceId = ProviderInstanceId.make("claude");
const parentModelSelection = {
  instanceId: parentProviderInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const childModelSelection = {
  instanceId: childProviderInstanceId,
  model: "claude-opus-4-1",
} satisfies ModelSelection;
const parentCreatedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const snoozedAt = DateTime.makeUnsafe("2026-07-24T09:05:00.000Z");
const snoozedUntil = DateTime.makeUnsafe("2026-07-25T09:00:00.000Z");
const childCreatedAt = DateTime.makeUnsafe("2026-07-24T09:10:00.000Z");

function makeParentThread(): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: parentThreadId,
    projectId: ProjectId.make("project:subagent-snooze"),
    title: "Snoozed parent",
    providerInstanceId: parentProviderInstanceId,
    modelSelection: parentModelSelection,
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: "feature/source",
    worktreePath: "/tmp/source-worktree",
    activeProviderThreadId: ProviderThreadId.make("provider-thread:subagent-snoozed-parent"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: parentThreadId,
    },
    forkedFrom: null,
    createdAt: parentCreatedAt,
    updatedAt: snoozedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil,
    snoozedAt,
    deletedAt: null,
    historyOrigin: "v1_import",
  };
}

it("keeps a subagent child awake when its parent thread is snoozed", () => {
  const parentThread: OrchestrationV2AppThread = {
    ...makeParentThread(),
    accountTipDismissed: true,
    notificationsMuted: true,
    autoModel: { picked: true, modelSelection: parentModelSelection, work: "coding" },
    titleRegeneration: { requestId: CommandId.make("command:parent-title"), startedAt: snoozedAt },
    toolOverrides: { mcpServers: { github: true } },
  };
  const childProviderThreadId = ProviderThreadId.make("provider-thread:subagent-awake-child");
  const parentNodeId = NodeId.make("node:subagent-parent");
  const childThread = makeSubagentChildThread({
    parentThread,
    childThreadId,
    parentNodeId,
    activeProviderThreadId: childProviderThreadId,
    providerInstanceId: childProviderInstanceId,
    modelSelection: childModelSelection,
    title: "Awake child",
    now: childCreatedAt,
    createdBy: "agent",
    creationSource: "provider",
  });

  assert.isNull(childThread.snoozedUntil);
  assert.isNull(childThread.snoozedAt);
  assert.isNull(childThread.titleRegeneration);
  assert.equal(childThread.projectId, parentThread.projectId);
  assert.equal(childThread.runtimeMode, parentThread.runtimeMode);
  assert.equal(childThread.interactionMode, parentThread.interactionMode);
  assert.equal(childThread.branch, parentThread.branch);
  assert.equal(childThread.worktreePath, parentThread.worktreePath);
  assert.deepEqual(childThread.toolOverrides, parentThread.toolOverrides);
  assert.equal(childThread.providerInstanceId, childProviderInstanceId);
  assert.deepEqual(childThread.modelSelection, childModelSelection);
  assert.equal(childThread.activeProviderThreadId, childProviderThreadId);
  assert.isUndefined(childThread.historyOrigin);
  assert.isUndefined(childThread.accountTipDismissed);
  assert.isUndefined(childThread.notificationsMuted);
  assert.isUndefined(childThread.autoModel);
  assert.deepEqual(childThread.lineage, {
    parentThreadId,
    relationshipToParent: "subagent",
    rootThreadId: parentThreadId,
  });
  assert.deepEqual(childThread.forkedFrom, {
    type: "node",
    nodeId: parentNodeId,
  });
});

it("a subagent has its own usage limit pauses, and no part in what its lead is in the middle of", () => {
  const sourceRunId = RunId.make("lead-run");
  const requestId = CommandId.make("lead-request");
  const ownState = {
    delegatedLimitWaits: [{ runId: sourceRunId, armedAtMs: 1 }],
    limitRecovery: {
      runId: sourceRunId,
      resetAt: DateTime.formatIso(snoozedAt),
      autoResume: true,
    },
    pendingAccountMove: {
      requestId,
      sourceRunId,
      modelSelection: parentModelSelection,
      accountName: "Second account",
      requestedAtMs: 1,
      waitingForCommand: true,
    },
    rollbackRequestId: requestId,
    rollbackFailure: { requestId, message: "The files changed since." },
    createdChat: { creatorThreadId: parentThreadId, firstRunId: sourceRunId, startup: "pending" },
    agentSelectionAfterRunId: sourceRunId,
    agentSelectionAt: snoozedAt,
    lastSnoozeWakeAt: snoozedAt,
    pinnedAt: snoozedAt,
    pinOrderKey: "m",
    pinnedMessages: [{ messageId: MessageId.make("message:lead"), pinnedAt: snoozedAt }],
  } satisfies Partial<OrchestrationV2AppThread>;
  const child = makeSubagentChildThread({
    parentThread: { ...makeParentThread(), ...ownState },
    childThreadId,
    parentNodeId: NodeId.make("node:subagent-parent"),
    activeProviderThreadId: null,
    providerInstanceId: childProviderInstanceId,
    modelSelection: childModelSelection,
    title: "New subagent",
    now: childCreatedAt,
    createdBy: "agent",
    creationSource: "mcp",
  });
  for (const name of Object.keys(ownState)) assert.notProperty(child, name);
});

it("creates subagents without their parent's move metadata or picture", () => {
  const environmentId = EnvironmentId.make("mac");
  const movedAt = DateTime.formatIso(snoozedAt);
  const parentThread: OrchestrationV2AppThread = {
    ...makeParentThread(),
    movedFrom: {
      environmentId,
      threadId: ThreadId.make("original-chat"),
      label: "Mac",
      movedAt,
      estimatedContextTokens: 40_000,
    },
    movedTo: { environmentId, threadId: ThreadId.make("returned-chat"), movedAt },
    moveImport: { commandId: CommandId.make("import"), total: 1, received: 1 },
    appearance: { picture: { kind: "topic" } },
    detectedPicture: { assetId: "picture~lead", mimeType: "image/png", color: null },
  };
  const child = makeSubagentChildThread({
    parentThread,
    childThreadId,
    parentNodeId: NodeId.make("node:subagent-parent"),
    activeProviderThreadId: null,
    providerInstanceId: childProviderInstanceId,
    modelSelection: childModelSelection,
    title: "New subagent",
    now: childCreatedAt,
    createdBy: "agent",
    creationSource: "mcp",
  });

  assert.isUndefined(child.movedFrom);
  assert.isUndefined(child.movedTo);
  assert.isUndefined(child.moveImport);
  assert.isUndefined(child.historyOrigin);
  // The lead's picture file is deleted with the chat it names.
  assert.isUndefined(child.appearance);
  assert.isUndefined(child.detectedPicture);
});

it("starts a nested review with its own usage waits and account", () => {
  const runId = RunId.make("run:lead");
  const armedAtMs = DateTime.toEpochMillis(parentCreatedAt);
  const parentThread = {
    ...makeParentThread(),
    delegatedLimitWaits: [
      { runId: RunId.make("run:earlier"), armedAtMs },
      { runId, armedAtMs },
    ],
    limitRecovery: { runId, resetAt: DateTime.formatIso(snoozedUntil), autoResume: false },
    pendingAccountMove: {
      requestId: CommandId.make("command:move"),
      sourceRunId: runId,
      modelSelection: parentModelSelection,
      accountName: "Other account",
      requestedAtMs: armedAtMs,
      waitingForCommand: true,
    },
  };
  const child = makeSubagentChildThread({
    parentThread,
    childThreadId,
    parentNodeId: NodeId.make("node:review"),
    activeProviderThreadId: null,
    providerInstanceId: childProviderInstanceId,
    modelSelection: childModelSelection,
    title: "Check review",
    now: childCreatedAt,
    createdBy: "agent",
    creationSource: "mcp",
  });

  assert.deepEqual(child.delegatedLimitWaits ?? [], []);
  assert.isUndefined(child.limitRecovery);
  assert.isUndefined(child.pendingAccountMove);
  assert.deepEqual(child.modelSelection, childModelSelection);
  assert.lengthOf(parentThread.delegatedLimitWaits, 2);
});

it("attributes native subagent prompts to their parent thread", () => {
  for (const role of ["user", "assistant"] as const) {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make(`native-${role}`),
      turnItemId: TurnItemId.make(`native-${role}`),
      threadId: childThreadId,
      senderThreadId: parentThreadId,
      rootNodeId: NodeId.make("child-root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role,
      text: role === "user" ? "Review the changes" : "Review complete",
      ordinal: 100,
      now: childCreatedAt,
    });
    assert.equal(artifacts.message.threadId, childThreadId);
    assert.equal(artifacts.message.senderThreadId, role === "user" ? parentThreadId : undefined);
    if (artifacts.turnItem.type === "user_message") {
      assert.equal(artifacts.turnItem.senderThreadId, parentThreadId);
    }
  }
});

function taskFixture() {
  const projection = emptyProjection({
    type: "thread.created",
    id: EventId.make("task-fixture"),
    threadId: parentThreadId,
    occurredAt: parentCreatedAt,
    payload: makeParentThread(),
  });
  const run: OrchestrationV2Run = {
    id: RunId.make("initial"),
    threadId: parentThreadId,
    ordinal: 1,
    providerInstanceId: parentProviderInstanceId,
    modelSelection: parentModelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: RunAttemptId.make("attempt"),
    status: "completed",
    requestedAt: parentCreatedAt,
    startedAt: parentCreatedAt,
    completedAt: childCreatedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  return { projection: { ...projection, runs: [run] }, run };
}

it("reports the run that ended last, not the highest ordinal", () => {
  const { projection, run } = taskFixture();
  // A restart continuation (ordinal 4) ran ahead of held queued runs 2 and 3.
  const ended = (ordinal: number, completedAt: string): OrchestrationV2Run => ({
    ...run,
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    completedAt: DateTime.makeUnsafe(completedAt),
  });
  const progress = delegatedTaskProgress({
    ...projection,
    runs: [
      { ...run, status: "cancelled" },
      ended(4, "2026-07-24T10:00:00.000Z"),
      ended(2, "2026-07-24T10:05:00.000Z"),
      ended(3, "2026-07-24T10:10:00.000Z"),
    ],
  });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.ordinal, 3);
});

it("a result waiting in a queue that a person has to resume is no work the task still owes", () => {
  const { projection, run } = taskFixture();
  const below = NodeId.make("task:below");
  const message = MessageId.make("message:below");
  const state = (queueHoldReason: OrchestrationV2Run["queueHoldReason"]) =>
    delegatedTaskProgress({
      ...projection,
      runs: [
        { ...run, status: "failed" },
        {
          ...run,
          id: RunId.make("run:wake"),
          ordinal: 2,
          userMessageId: message,
          status: "queued",
          startedAt: null,
          completedAt: null,
          queueHeld: true,
          queueHoldReason,
        },
      ],
      messages: [
        {
          id: message,
          runId: RunId.make("run:wake"),
          delegatedCompletion: { parentRunId: run.id, generation: 1, taskIds: [below] },
        },
      ],
      subagents: [
        {
          id: below,
          status: "completed",
          completionDelivery: { state: "claimed", observedByRunId: null },
        },
      ],
    }).state;
  assert.equal(state({ kind: "failure", sourceRunId: run.id }), "result_available");
  assert.equal(state({ kind: "manual" }), "result_available");
  // These go on by themselves.
  assert.equal(
    state({
      kind: "restart",
      sourceRunId: run.id,
      worktreePath: null,
      requiresWorktree: false,
    }),
    "waiting_for_children",
  );
});

it("waits for nested work and retains the report across monitor acknowledgements", () => {
  const { projection, run } = taskFixture();
  const below = NodeId.make("task:below");
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ id: below, status: "running" }] }).state,
    "waiting_for_children",
  );
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ id: below, status: "completed" }] }).state,
    "result_available",
  );
  assert.equal(
    delegatedTaskProgress({ ...projection, subagents: [{ id: below, status: "idle" }] }).state,
    "result_available",
  );
  for (const state of ["pending", "claimed"] as const) {
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        subagents: [
          { id: below, status: "completed", completionDelivery: { state, observedByRunId: null } },
        ],
      }).state,
      "waiting_for_children",
    );
  }
  for (const state of ["acknowledged", "delivered", "disposed"] as const) {
    assert.equal(
      delegatedTaskProgress({
        ...projection,
        subagents: [
          { id: below, status: "completed", completionDelivery: { state, observedByRunId: null } },
        ],
      }).state,
      "result_available",
    );
  }
  assert.equal(
    delegatedTaskProgress({
      ...projection,
      providerThreads: [
        { pendingBackgroundTasks: [{ taskId: "background-audit", kind: "command" }] },
      ],
    }).state,
    "waiting_for_children",
  );
  const pending = {
    ...run,
    id: RunId.make("followup"),
    ordinal: 2,
    status: "queued" as const,
    startedAt: null,
  };
  assert.equal(delegatedTaskProgress({ ...projection, runs: [run, pending] }).state, "working");
  // Stop or a restart holds queued wakes for the user; they are not work the task owes.
  const cancelled = { ...run, status: "cancelled" as const };
  const held = delegatedTaskProgress({
    ...projection,
    runs: [cancelled, { ...pending, queueHeld: true }],
  });
  assert.equal(held.state, "result_available");
  assert.equal(held.resultRun?.id, cancelled.id);
  const report = { ...pending, status: "completed" as const, startedAt: parentCreatedAt };
  const monitor = {
    ...report,
    id: RunId.make("monitor"),
    userMessageId: MessageId.make("monitor-message"),
    ordinal: 3,
  };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("monitor-message"),
    turnItemId: TurnItemId.make("monitor-item"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "user",
    text: "Monitor update",
    ordinal: 3,
    now: childCreatedAt,
  });
  const progress = delegatedTaskProgress({
    ...projection,
    runs: [run, report, monitor],
    messages: [
      {
        ...artifacts.message,
        runId: monitor.id,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor update",
        },
      },
    ],
  });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.id, report.id);
});

it("keeps real work eligible after a mid-turn monitor steer", () => {
  const { projection, run } = taskFixture();
  const progress = delegatedTaskProgress({
    ...projection,
    messages: [
      {
        id: MessageId.make("monitor-steer"),
        runId: run.id,
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Output" },
      },
    ],
  });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.id, run.id);
});

it("holds monitor waits until the final notification run is consumed", () => {
  const { projection, run } = taskFixture();
  assert.equal(
    delegatedTaskProgress({ ...projection, hasOpenMonitors: true }).state,
    "waiting_for_children",
  );
  const wake = {
    ...run,
    id: RunId.make("monitor-exit"),
    userMessageId: MessageId.make("monitor-exit"),
    ordinal: 2,
  };
  const messages = [
    {
      id: wake.userMessageId,
      runId: wake.id,
      notification: {
        source: { kind: "monitor" as const },
        outcome: "completed" as const,
        summary: "Exited",
      },
    },
  ];
  assert.equal(
    delegatedTaskProgress({ ...projection, runs: [run, { ...wake, status: "running" }], messages })
      .state,
    "working",
  );
  const progress = delegatedTaskProgress({ ...projection, runs: [run, wake], messages });
  assert.equal(progress.state, "result_available");
  assert.equal(progress.resultRun?.id, wake.id);
  const outputId = MessageId.make("monitor-output");
  const outputWake = { ...wake, userMessageId: outputId };
  const steeredExit = delegatedTaskProgress({
    ...projection,
    runs: [run, outputWake],
    messages: [
      {
        id: outputId,
        runId: wake.id,
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Output" },
      },
      ...messages,
    ],
  });
  assert.equal(steeredExit.resultRun?.id, wake.id);
  // On a fresh server, the memory-only monitor no longer holds its old task.
  assert.equal(delegatedTaskProgress(projection).state, "result_available");
});

// A child that ends its report with a watch still open is woken when the watch ends and
// answers in a line; on 2026-11-28 that line reached the lead in place of a 6187-char report.
describe("a wake reply never replaces the task's report", () => {
  const { projection, run } = taskFixture();
  const at = (seconds: number) => DateTime.add(childCreatedAt, { seconds });
  const taskRun = (
    ordinal: number,
    status: OrchestrationV2Run["status"] = "completed",
  ): OrchestrationV2Run => ({
    ...run,
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    userMessageId: MessageId.make(`prompt:${ordinal}`),
    status,
    completedAt: at(ordinal * 60),
  });
  const reply = (target: OrchestrationV2Run, text: string) => {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make(`reply:${target.id}`),
      turnItemId: TurnItemId.make(`reply:${target.id}`),
      threadId: childThreadId,
      rootNodeId: NodeId.make("root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "assistant",
      text,
      ordinal: target.ordinal,
      now: at(target.ordinal * 60),
    });
    return {
      message: { ...artifacts.message, runId: target.id },
      turnItem: { ...artifacts.turnItem, runId: target.id },
    };
  };
  const wakeMessage = (target: OrchestrationV2Run) => ({
    id: target.userMessageId,
    notification: {
      source: { kind: "monitor" as const },
      outcome: "completed" as const,
      summary: "Gate: exited 0",
    },
  });
  const resultOf = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    replies: ReadonlyArray<readonly [OrchestrationV2Run, string]>,
    notified: ReadonlyArray<OrchestrationV2Run>,
  ) => {
    const records = replies.map(([target, text]) => reply(target, text));
    return delegatedTaskResult(
      {
        ...projection,
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      resultRun,
      { runs, messages: notified.map(wakeMessage) },
    ).text;
  };
  const report = "Report: ".padEnd(400, "x");
  const first = taskRun(1);
  const wake = taskRun(2);

  it("delivers the child’s final plan to the lead once, even with no assistant text", () => {
    const markdown = "# Plan\n\n1. Write a.txt";
    const note = reply(first, "Ready for review.");
    if (note.turnItem.type !== "assistant_message") return assert.fail("Expected a reply");
    const card = {
      ...note.turnItem,
      id: TurnItemId.make("card"),
      type: "proposed_plan" as const,
      planId: PlanId.make("proposal"),
      markdown,
      streaming: false,
      ordinal: 2,
    };
    const context = { runs: [first], messages: [] };
    const only = delegatedTaskResult({ messages: [], turnItems: [card] }, first, context);
    assert.equal(only.text, markdown);
    assert.equal(only.turnItemId, card.id);
    const report = delegatedTaskResult(
      { messages: [note.message], turnItems: [note.turnItem, card] },
      first,
      context,
    );
    assert.equal(report.text, note.message.text + "\n\n" + markdown);
    const repeated = reply(first, markdown);
    assert.equal(
      delegatedTaskResult(
        { messages: [repeated.message], turnItems: [card, repeated.turnItem] },
        first,
        context,
      ).text,
      markdown,
    );
    for (const draft of [
      { ...card, streaming: true },
      { ...card, runId: wake.id },
      { ...card, parentItemId: note.turnItem.id },
    ]) {
      assert.equal(
        delegatedTaskResult(
          { messages: [note.message], turnItems: [note.turnItem, draft] },
          first,
          context,
        ).text,
        note.message.text,
      );
    }
  });

  it("reports the last message in the chat, also when an earlier one closed later", () => {
    const parts = ["All tests pass.", "The fix is committed. I\u2019m"].map((text, index) => {
      const { message, turnItem } = reply(first, text);
      const messageId = MessageId.make(`part:${index}`);
      return {
        message: {
          ...message,
          id: messageId,
          updatedAt: DateTime.add(message.updatedAt, { milliseconds: index * 8 }),
        },
        turnItem: {
          ...turnItem,
          id: TurnItemId.make(`part:${index}`),
          messageId,
          ordinal: 10 - index,
        },
      };
    });
    const result = delegatedTaskResult(
      {
        messages: parts.map((record) => record.message),
        turnItems: parts.map((record) => record.turnItem),
      },
      first,
      { runs: [first], messages: [] },
    );
    assert.equal(result.text, "All tests pass.");
    // A partial projection can have the finished row without its message record.
    const rowOnly = subagentResultForRun(
      {
        messages: [parts[1]!.message],
        turnItems: parts.map((record) => record.turnItem),
      },
      first,
    );
    assert.equal(rowOnly.text, "All tests pass.");
    assert.equal(rowOnly.messageId, parts[0]!.message.id);
    assert.equal(rowOnly.turnItemId, parts[0]!.turnItem.id);
  });

  it("reports the last of two messages that ended in the same millisecond", () => {
    const stored = [first, first].map((target, index) => {
      const { message, turnItem } = reply(target, index === 0 ? "I start now." : "All tests pass.");
      const messageId = MessageId.make(`part:${index}`);
      return {
        message: { ...message, id: messageId },
        turnItem: { ...turnItem, id: TurnItemId.make(`part:${index}`), messageId, ordinal: index },
      };
    });
    const result = delegatedTaskResult(
      {
        messages: stored.map((record) => record.message),
        turnItems: stored.map((record) => record.turnItem),
      },
      first,
      { runs: [first], messages: [] },
    );
    assert.equal(result.text, "All tests pass.");
  });

  it("delivers a shorter wake reply first, then the earlier report", () => {
    assert.equal(
      resultOf(
        [first, wake],
        wake,
        [
          [first, report],
          [wake, "Nothing to add."],
        ],
        [wake],
      ),
      `Nothing to add.\n\nEarlier reply in this task:\n\n${report}`,
    );
    assert.deepEqual(
      delegatedTaskResultRunIds(wake, { runs: [first, wake], messages: [wakeMessage(wake)] }),
      [wake.id, first.id],
    );
  });

  // Seeds 740005 and 740021. The lead asked a remote worker for an update
  // while its own subagent was busy. The last turn just acknowledged the news.
  it("keeps the newer of two equally long reports when a wake follows", () => {
    const update = taskRun(2);
    const last = taskRun(3);
    for (const runs of [
      [first, update, last],
      [last, update, first],
    ]) {
      assert.equal(
        resultOf(
          runs,
          last,
          [
            [first, "Tests failed."],
            [update, "Tests passed."],
            [last, "Noted."],
          ],
          [last],
        ),
        "Noted.\n\nEarlier reply in this task:\n\nTests passed.",
      );
    }
  });

  it("a recovered wake still carries the report after a limit, restart and retry", () => {
    const cut = taskRun(2, "failed");
    const continued = { ...taskRun(3, "interrupted"), delegatedLimitContinuationOfRunId: cut.id };
    const restarted = { ...taskRun(4, "failed"), restartContinuationOfRunId: continued.id };
    const retried = { ...taskRun(5), providerRetryContinuationOfRunId: restarted.id };
    const runs = [retried, first, restarted, cut, continued];
    const replies = [
      [first, report],
      [cut, "Abandoned"],
      [retried, "Noted."],
    ] as const;
    assert.equal(
      resultOf(runs, retried, replies, [cut]),
      `Noted.\n\nEarlier reply in this task:\n\n${report}`,
    );
    assert.equal(resultOf(runs, retried, replies, []), "Noted.");
  });

  it("keeps a shorter correction when the last reply acknowledges a child", () => {
    const correction = taskRun(2);
    const last = taskRun(3);
    const records = [
      reply(first, "The tests failed in two places."),
      reply(correction, "Now all pass."),
      reply(last, "Noted."),
    ];
    const result = delegatedTaskResult(
      {
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      last,
      {
        runs: [last, correction, first],
        messages: [
          { id: first.userMessageId, runId: first.id, createdBy: "agent", role: "user" },
          { id: correction.userMessageId, runId: correction.id, createdBy: "agent", role: "user" },
          wakeMessage(last),
        ],
      },
    );
    assert.equal(result.text, "Noted.\n\nEarlier reply in this task:\n\nNow all pass.");
  });

  it("keeps a recovered follow-up's shorter correction after a restart or limit instead of the old report", () => {
    const cut = taskRun(2, "cancelled");
    const resumed = { ...taskRun(3), restartContinuationOfRunId: cut.id };
    const last = taskRun(4);
    const records = [reply(first, report), reply(resumed, "Now all pass."), reply(last, "Noted.")];
    const result = delegatedTaskResult(
      {
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      last,
      {
        runs: [first, cut, resumed, last],
        messages: [
          { id: first.userMessageId, runId: first.id, createdBy: "agent", role: "user" },
          { id: cut.userMessageId, runId: cut.id, createdBy: "agent", role: "user" },
          {
            id: resumed.userMessageId,
            runId: resumed.id,
            notification: {
              source: { kind: "system" as const },
              outcome: "updated" as const,
              summary: "SSHCode restarted and resumed this turn",
            },
          },
          wakeMessage(last),
        ],
      },
    );
    assert.equal(result.text, "Noted.\n\nEarlier reply in this task:\n\nNow all pass.");
  });

  it("keeps a human follow-up's shorter correction instead of an earlier report", () => {
    const correction = taskRun(2);
    const last = taskRun(3);
    const records = [
      reply(first, report),
      reply(correction, "Now all pass."),
      reply(last, "Noted."),
    ];
    const result = delegatedTaskResult(
      {
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      last,
      {
        runs: [first, correction, last],
        messages: [
          { id: first.userMessageId, runId: first.id, createdBy: "agent", role: "user" },
          { id: correction.userMessageId, runId: correction.id, createdBy: "user", role: "user" },
          wakeMessage(last),
        ],
      },
    );
    assert.equal(result.text, "Noted.\n\nEarlier reply in this task:\n\nNow all pass.");
  });

  it("keeps a lead follow-up answered with 'Done.' behind a slightly longer wake acknowledgement", () => {
    const followUp = taskRun(2);
    const last = taskRun(3);
    const records = [
      reply(first, report),
      reply(followUp, "Done."),
      reply(last, "Subagent finished; nothing to add."),
    ];
    const result = delegatedTaskResult(
      {
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      last,
      {
        runs: [first, followUp, last],
        messages: [
          { id: first.userMessageId, runId: first.id, createdBy: "agent", role: "user" },
          { id: followUp.userMessageId, runId: followUp.id, createdBy: "agent", role: "user" },
          wakeMessage(last),
        ],
      },
    );
    assert.equal(
      result.text,
      "Subagent finished; nothing to add.\n\nEarlier reply in this task:\n\nDone.",
    );
  });

  it("does not treat a continuation whose parent run is missing as an automatic wake", () => {
    const orphaned = { ...taskRun(3), restartContinuationOfRunId: RunId.make("missing-parent") };
    const records = [reply(first, report), reply(orphaned, "Fixed.")];
    const result = delegatedTaskResult(
      {
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      orphaned,
      {
        runs: [first, orphaned],
        messages: [
          { id: first.userMessageId, runId: first.id, createdBy: "agent", role: "user" },
          {
            id: orphaned.userMessageId,
            runId: orphaned.id,
            notification: {
              source: { kind: "system" as const },
              outcome: "updated" as const,
              summary: "SSHCode restarted and resumed this turn",
            },
          },
        ],
      },
    );
    assert.equal(result.text, "Fixed.");
  });

  it("keeps the longest earlier reply, from any earlier finished run", () => {
    const interim = taskRun(2);
    const last = taskRun(3);
    assert.equal(
      resultOf(
        [first, interim, last],
        last,
        [
          [first, "Started the gate."],
          [interim, report],
          [last, "Done."],
        ],
        [interim, last],
      ),
      `Done.\n\nEarlier reply in this task:\n\n${report}`,
    );
  });

  it("keeps a longer final wake reply as it is", () => {
    assert.equal(
      resultOf(
        [first, wake],
        wake,
        [
          [first, "Waiting on the gate."],
          [wake, report],
        ],
        [wake],
      ),
      report,
    );
  });

  it("keeps a single run's reply, and a reply the user prompted", () => {
    assert.equal(resultOf([first], first, [[first, "Short."]], []), "Short.");
    assert.equal(
      resultOf(
        [first, wake],
        wake,
        [
          [first, report],
          [wake, "Short follow-up."],
        ],
        [],
      ),
      "Short follow-up.",
    );
    assert.deepEqual(delegatedTaskResultRunIds(wake, { runs: [first, wake], messages: [] }), [
      wake.id,
    ]);
  });

  // A subagent on another computer waits for its open question, which is answered for it after a
  // while. "Fine, red it is." answers that and is not what its lead asked for.
  it("keeps the report when the last reply only takes in the answer to its own question", () => {
    const answerTo = (target: OrchestrationV2Run) => ({
      id: target.userMessageId,
      role: "user" as const,
      createdBy: "user" as const,
    });
    const answered = { ...wake, userMessageId: MessageId.make("async-answer:question") };
    const cut = { ...answered, status: "failed" as const };
    const continued = { ...taskRun(3), delegatedLimitContinuationOfRunId: cut.id };
    for (const last of [answered, continued])
      assert.equal(
        delegatedTaskResult(
          {
            messages: [reply(first, report).message, reply(last, "Fine, red it is.").message],
            turnItems: [reply(first, report).turnItem, reply(last, "Fine, red it is.").turnItem],
          },
          last,
          {
            runs: last === answered ? [first, answered] : [first, cut, continued],
            messages: [answerTo(first), answerTo(answered)],
          },
        ).text,
        `Fine, red it is.\n\nEarlier reply in this task:\n\n${report}`,
      );
    // Work that waited for the answer replaces the shorter words before it.
    assert.equal(
      delegatedTaskResult(
        {
          messages: [reply(first, "Which one?").message, reply(answered, report).message],
          turnItems: [reply(first, "Which one?").turnItem, reply(answered, report).turnItem],
        },
        answered,
        { runs: [first, answered], messages: [answerTo(first), answerTo(answered)] },
      ).text,
      report,
    );
  });

  it("keeps a failed, cancelled or interrupted wake run's result", () => {
    for (const status of ["failed", "cancelled", "interrupted"] as const) {
      const ended = { ...wake, status };
      assert.notInclude(
        resultOf(
          [first, ended],
          ended,
          [
            [first, report],
            [ended, "Short."],
          ],
          [ended],
        ),
        "Earlier reply in this task",
      );
    }
  });

  it("counts the wake for the child's own subagent's result as automatic", () => {
    const records = [reply(first, report), reply(wake, "Subagent done; nothing to add.")];
    const result = delegatedTaskResult(
      {
        ...projection,
        messages: records.map((record) => record.message),
        turnItems: records.map((record) => record.turnItem),
      },
      wake,
      {
        runs: [first, wake],
        messages: [
          {
            id: wake.userMessageId,
            delegatedCompletion: {
              parentRunId: first.id,
              generation: 1,
              taskIds: [NodeId.make("grandchild")],
            },
          },
        ],
      },
    );
    assert.equal(
      result.text,
      `Subagent done; nothing to add.\n\nEarlier reply in this task:\n\n${report}`,
    );
    assert.equal(result.earlierReply?.messageId, records[0]!.message.id);
  });

  it.each([
    { name: "two notices in one turn", count: 2, end: first },
    { name: "one notice followed by a separate wake", count: 1, end: wake },
  ])("keeps the report through $name", ({ count, end }) => {
    const records = [report, "Noted.", "Thanks."].slice(0, count + 1).map((text, index) => {
      const { message, turnItem } = reply(first, text);
      const messageId = MessageId.make(`part:${index}`);
      return {
        message: { ...message, id: messageId, updatedAt: at(index) },
        turnItem: { ...turnItem, id: TurnItemId.make(`part:${index}`), messageId, ordinal: index },
      };
    });
    const replies = end === wake ? [...records, reply(wake, "Thanks.")] : records;
    const result = delegatedTaskResult(
      {
        messages: replies.map(({ message }) => message),
        turnItems: replies.map(({ turnItem }) => turnItem),
      },
      end,
      {
        runs: end === wake ? [first, wake] : [first],
        messages: [
          ...Array.from({ length: count }, (_, index) => ({
            ...wakeMessage(first),
            id: MessageId.make(`news:${index}`),
            runId: first.id,
          })),
          ...(end === wake ? [wakeMessage(wake)] : []),
        ],
      },
    );
    assert.equal(result.text, `Thanks.\n\nEarlier reply in this task:\n\n${report}`);
    assert.equal(result.earlierReply?.messageId, records[0]!.message.id);
  });

  // News can come while the agent writes its report. It answers that before the same turn ends.
  it.each([
    { kept: true, name: "a long report", before: report, last: "Noted.", news: true },
    { kept: false, name: "a passing remark", before: "Now the tests.", last: "Done.", news: true },
    { kept: false, name: "a report nothing came after", before: report, last: "Ok.", news: false },
    { kept: false, name: "an earlier, longer report", before: report, last: report, news: true },
  ])("in one turn, $name before the last reply stays: $kept", ({ before, kept, last, news }) => {
    const records = [reply(first, before), reply(first, last)].map((record, index) => ({
      message: { ...record.message, id: MessageId.make(`reply:${index}`) },
      turnItem: {
        ...record.turnItem,
        id: TurnItemId.make(`reply:${index}`),
        messageId: MessageId.make(`reply:${index}`),
        ordinal: index + 2,
      },
    }));
    const { earlierReply, text } = delegatedTaskResult(
      {
        messages: records.map((record, index) => ({ ...record.message, updatedAt: at(index) })),
        turnItems: records.map((record) => record.turnItem),
      },
      first,
      {
        runs: [first],
        messages: [
          { id: first.userMessageId, runId: first.id },
          ...(news ? [{ ...wakeMessage(first), id: MessageId.make("news"), runId: first.id }] : []),
        ],
      },
    );
    assert.equal(text, kept ? `${last}\n\nEarlier reply in this task:\n\n${before}` : last);
    assert.equal(earlierReply?.messageId, kept ? records[0]!.message.id : undefined);
  });

  describe("review-1 defects", () => {
    it("defect: empty wake reply must not lose a short earlier report or prepend empty-result fallback", () => {
      const shortReport = "All 42 tests pass; commit abc1234.";
      // Wake run wrote no assistant message at all -> subagentResultForRun returns the 49-char fallback.
      assert.equal(resultOf([first, wake], wake, [[first, shortReport]], [wake]), shortReport);
      // Long earlier report should not be prefixed with "Child task completed without an assistant result."
      assert.equal(resultOf([first, wake], wake, [[first, report]], [wake]), report);
    });

    it("defect: delegatedTaskResult must not resurrect a rolled_back earlier run", () => {
      const rolledBack = taskRun(1, "rolled_back");
      const wakeRun = taskRun(2, "completed");
      assert.deepEqual(
        delegatedTaskResultRunIds(wakeRun, {
          runs: [rolledBack, wakeRun],
          messages: [wakeMessage(wakeRun)],
        }),
        [wakeRun.id],
      );
      assert.equal(
        resultOf(
          [rolledBack, wakeRun],
          wakeRun,
          [
            [rolledBack, report],
            [wakeRun, "Clean final answer."],
          ],
          [wakeRun],
        ),
        "Clean final answer.",
      );
    });

    it("defect: provider retry or restart continuation must not append pre-failure partial output", () => {
      const failedAttempt = taskRun(1, "failed");
      const retryRun: OrchestrationV2Run = {
        ...taskRun(2, "completed"),
        providerRetryContinuationOfRunId: failedAttempt.id,
      };
      const records = [
        reply(failedAttempt, report),
        reply(retryRun, "Fixed in commit abc1234; tests green."),
      ];
      const result = delegatedTaskResult(
        {
          ...projection,
          messages: records.map((record) => record.message),
          turnItems: records.map((record) => record.turnItem),
        },
        retryRun,
        {
          runs: [failedAttempt, retryRun],
          messages: [
            {
              id: retryRun.userMessageId,
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: "Automatically retrying the same model",
              },
            },
          ],
        },
      );
      assert.equal(result.text, "Fixed in commit abc1234; tests green.");
    });
  });
});

it("exposes the provider failure rather than a progress message from the failed run", () => {
  const { projection, run } = taskFixture();
  const failedRun = { ...run, status: "failed" as const };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("progress"),
    turnItemId: TurnItemId.make("error"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "Starting the audit.",
    ordinal: 1,
    now: childCreatedAt,
  });
  if (artifacts.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  const failure = {
    class: "unknown" as const,
    message: "You've hit your usage limit. Try again Sep 14 at 7:20 PM.",
    code: null,
    retryable: false,
  };
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [{ ...artifacts.message, runId: run.id }],
      turnItems: [{ ...artifacts.turnItem, type: "error", runId: run.id, failure }],
    },
    failedRun,
  );
  assert.equal(result.text, failure.message);
  assert.equal(result.turnItemId, artifacts.turnItem.id);
  assert.isNull(result.messageId);
});

it("keeps the final report of a run that failed after its turn ended", () => {
  const { projection, run } = taskFixture();
  const failedRun = { ...run, status: "failed" as const };
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make("report"),
    turnItemId: TurnItemId.make("report"),
    threadId: parentThreadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text: "Review complete: no blocking issues.",
    ordinal: 1,
    now: childCreatedAt,
  });
  if (artifacts.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  const failure = {
    class: "unknown" as const,
    message: "Connection failed repeatedly",
    code: null,
    retryable: false,
  };
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [{ ...artifacts.message, runId: run.id }],
      turnItems: [
        { ...artifacts.turnItem, runId: run.id },
        {
          ...artifacts.turnItem,
          id: TurnItemId.make("error"),
          ordinal: 2,
          type: "error",
          runId: run.id,
          failure,
        },
      ],
    },
    failedRun,
  );
  assert.include(result.text, failure.message);
  assert.include(result.text, "Review complete: no blocking issues.");
});

// Antigravity writes Google's quota notice as the turn's last message, and the adapter fails
// the run with that same text.
it("does not present a failure the agent wrote as its last message as its report", () => {
  const { projection, run } = taskFixture();
  const failedRun = { ...run, status: "failed" as const };
  const message = (id: string, text: string, ordinal: number) => {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make(id),
      turnItemId: TurnItemId.make(id),
      threadId: parentThreadId,
      rootNodeId: NodeId.make("root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "assistant",
      text,
      ordinal,
      now: childCreatedAt,
    });
    if (artifacts.turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
    return {
      message: { ...artifacts.message, runId: run.id },
      turnItem: { ...artifacts.turnItem, runId: run.id },
    };
  };
  const progress = message("progress", "Adding a client-side test for the resync snapshot.", 1);
  const notice = message(
    "notice",
    "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h33m33s.\n",
    2,
  );
  const failure = {
    class: "usage_limit" as const,
    message:
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h33m33s.",
    code: "antigravity_quota",
    retryable: false,
  };
  const result = subagentResultForRun(
    {
      ...projection,
      messages: [progress.message, notice.message],
      turnItems: [
        progress.turnItem,
        notice.turnItem,
        {
          ...notice.turnItem,
          id: TurnItemId.make("error"),
          ordinal: 3,
          type: "error",
          failure,
        },
      ],
    },
    failedRun,
  );
  assert.equal(
    result.text,
    `${failure.message}\n\nLast assistant message before the run failed:\n\nAdding a client-side test for the resync snapshot.`,
  );
});

it.effect("ends an orphaned native subagent's node when only its record already ended", () =>
  Effect.gen(function* () {
    const id = NodeId.make("node:orphaned-native-subagent");
    const subagent = { id, origin: "provider_native", status: "running", runId: null };
    const events = yield* endOrphanedNativeSubagent({
      projection: {
        subagents: [subagent],
        nodes: [{ id, status: "running", runId: null }],
        turnItems: [],
      } as never,
      subagentId: id,
      status: "cancelled",
      now: yield* DateTime.now,
      emitted: [
        { type: "subagent.updated", payload: { ...subagent, status: "cancelled" } },
      ] as never,
      allocateEventId: () => Effect.succeed(EventId.make("event:orphaned-native-subagent")),
    });
    assert.deepEqual(
      events.map((event) => [event.type, event.type === "node.updated" && event.payload.status]),
      [["node.updated", "cancelled"]],
    );
  }),
);

it.effect("ends a runless root turn's items when its node already ended", () =>
  Effect.gen(function* () {
    const root = {
      id: NodeId.make("node:runless-root"),
      kind: "root_turn",
      status: "running",
      runId: null,
    };
    const item = (id: string) => ({ id, nodeId: root.id, runId: null, status: "running" });
    const events = yield* endRunlessRootTurns({
      threadId: childThreadId,
      providerInstanceId: parentProviderInstanceId,
      projection: {
        nodes: [root],
        providerTurns: [],
        turnItems: [item("turn-item:command"), item("turn-item:reasoning")],
      } as never,
      status: "cancelled",
      now: yield* DateTime.now,
      emitted: [
        {
          type: "turn-item.updated",
          payload: { ...item("turn-item:command"), status: "cancelled" },
        },
        { type: "node.updated", payload: { ...root, status: "cancelled" } },
      ] as never,
      allocateEventId: () => Effect.succeed(EventId.make("event:runless-root")),
    });
    assert.deepEqual(
      events.map(
        (event) => `${event.type} ${event.type === "turn-item.updated" && event.payload.id}`,
      ),
      ["turn-item.updated turn-item:reasoning"],
    );
  }),
);
