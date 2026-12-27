import {
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import {
  applyOrchestrationV2ProjectionEvent,
  backgroundWorkCandidates,
  findLatestProjectedSubagent,
  findProjectedMessage,
  findProjectedSubagent,
  findProjectedTurnItem,
  projectedPlanItems,
  projectedUserActions,
  replaceVisibleTurnItem,
} from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { createQuestionHistoryProjector } from "@t3tools/client-runtime/state/thread-requests";
import * as NodeUtil from "node:util";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { projectVisibleUserItems } from "../ChatView.logic";
import { createTurnDiffSummaries } from "../../hooks/useTurnDiffSummaries";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  type TimelineEntriesInput,
  type TimelineEntriesProjection,
} from "../../session-logic";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import type { ChatMessage } from "../../types";
import {
  decorateMessagesTimelineRows,
  deriveMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  timelineEntryTurnFoldRunId,
  timelineFindTarget,
  type MessagesTimelineRowsProjection,
} from "./MessagesTimeline.logic";

function createRng(seed: number) {
  let state = seed >>> 0 || 1;
  return {
    next: () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    },
    int: (max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return max <= 0 ? 0 : Math.floor((state / 2 ** 32) * max);
    },
    chance: (num: number, den = 100) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * den) < num;
    },
    pick: <T>(items: readonly T[]): T => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return items[Math.floor((state / 2 ** 32) * items.length)]!;
    },
  };
}

function isoAt(baseMs: number, offsetSeconds: number): string {
  return new Date(baseMs + offsetSeconds * 1000).toISOString();
}

function makeEventId(n: number) {
  return `evt-${n}` as OrchestrationV2DomainEvent["id"];
}

function assertSame(actual: unknown, expected: unknown, label: string) {
  if (!NodeUtil.isDeepStrictEqual(actual, expected)) {
    expect(actual, label).toEqual(expected);
  }
}

interface FuzzStats {
  boundaryReuses: number;
  agentCardsSeen: number;
  rollbacksSeen: number;
  olderPagesLoaded: number;
  reconnectsSeen: number;
}

function runSequence(seed: number, steps: number, stats: FuzzStats) {
  const rng = createRng(seed);
  // Start near midnight so midnight crossings and backwards clocks hit real day boundaries.
  const baseMs = Date.UTC(2026, 8, 10, 23, 59, 40);
  let clockSec = 0;
  let eventSeq = 1;
  let itemSeq = 1;
  let runSeq = 1;
  let runOrdinalCounter = 1;
  let attemptSeq = 1;
  let nodeSeq = 1;
  let requestSeq = 1;
  let planSeq = 1;
  let checkpointSeq = 1;
  let ordinalCounter = 100;

  let proj: OrchestrationV2ThreadProjection = makeThreadProjectionFixture();
  const threadId = proj.thread.id;
  const providers = [
    ProviderInstanceId.make("codex"),
    ProviderInstanceId.make("claude"),
    ProviderInstanceId.make("antigravity"),
  ];
  let activeProvider = providers[0]!;

  const questionProjector = createQuestionHistoryProjector();
  const summarizeCheckpoints = createTurnDiffSummaries();
  let visibleUsersProj: ReturnType<typeof projectVisibleUserItems> | null = null;
  let entriesProj: TimelineEntriesProjection | null = null;
  let rowsProjA: MessagesTimelineRowsProjection | null = null;
  let rowsProjB: MessagesTimelineRowsProjection | null = null;

  let optimisticMessages: ChatMessage[] = [];
  let anchoredMessages: ChatMessage[] = [];
  let queuedMessageIds: MessageId[] = [];
  let liveThoughts = rng.chance(35);
  let discordA = rng.chance(50);
  let discordB = !discordA;
  let casualVoice = rng.chance(25);
  let botChat = rng.chance(20);
  let hasMoreHistory = rng.chance(40);
  let supportsConversationRollback = rng.chance(50);
  let runlessWorkActive = false;
  let worktreeSetup: WorktreeSetupSnapshot | null = null;
  let lastVisitedAt: string | null = rng.chance(70) ? isoAt(baseMs, -10) : null;
  let openedAt = isoAt(baseMs, 12);
  let nowDate = new Date(baseMs + 20 * 1000);
  let expandedRunIdsA = new Set<RunId>();
  let expandedAttemptIdsA = new Set<RunAttemptId>();
  let expandedWorkGroupIdsA = new Set<string>();
  let expandedRunIdsB = new Set<RunId>();
  let attachmentUrlById = new Map<string, string>();
  let providerByRunId = new Map<string, string>();

  const currentRun = (): OrchestrationV2Run | undefined => proj.runs.at(-1);
  const currentNodeId = (runId: RunId | null): NodeId | null => {
    if (!runId) return null;
    const node = proj.nodes.findLast((n) => n.runId === runId);
    return node?.id ?? null;
  };

  const applyEvent = (
    event: OrchestrationV2DomainEvent,
    opts?: { partialTimeline?: boolean; latestLocalTurnOrdinal?: number | null },
  ) => {
    const next = applyOrchestrationV2ProjectionEvent(proj, event, opts);
    if (next) proj = next;
  };

  const makeBaseItem = (runId: RunId | null, overrideSec?: number, overrideOrdinal?: number) => {
    const sec = overrideSec ?? clockSec;
    const at = DateTime.makeUnsafe(isoAt(baseMs, sec));
    const id = TurnItemId.make(`item-${itemSeq++}`);
    const ordinal = overrideOrdinal ?? ordinalCounter++;
    return {
      id,
      threadId,
      runId,
      nodeId: currentNodeId(runId),
      providerThreadId: null,
      providerTurnId: runId ? ProviderTurnId.make(`pt-${runId}`) : null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
    };
  };

  const createNewRun = (options?: {
    ordinal?: number;
    status?: OrchestrationV2Run["status"];
    restartContinuationOfRunId?: RunId;
    withPrompt?: boolean;
    promptSec?: number;
  }) => {
    const id = RunId.make(`run-${runSeq++}`);
    const ordinal = options?.ordinal ?? runOrdinalCounter++;
    const sec = options?.promptSec ?? clockSec;
    const at = DateTime.makeUnsafe(isoAt(baseMs, sec));
    const userMessageId = MessageId.make(`msg-user-${id}`);
    const run: OrchestrationV2Run = {
      id,
      threadId,
      ordinal,
      providerInstanceId: activeProvider,
      modelSelection: { instanceId: activeProvider, model: "fixture" },
      providerThreadId: null,
      userMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status: options?.status ?? "running",
      requestedAt: at,
      startedAt: options?.status === "queued" ? null : at,
      completedAt:
        options?.status === "completed" ||
        options?.status === "failed" ||
        options?.status === "interrupted" ||
        options?.status === "cancelled" ||
        options?.status === "rolled_back"
          ? at
          : null,
      checkpointId: null,
      contextHandoffId: null,
      ...(options?.restartContinuationOfRunId
        ? { restartContinuationOfRunId: options.restartContinuationOfRunId }
        : {}),
    };
    providerByRunId = new Map(providerByRunId).set(id, activeProvider);
    applyEvent({
      id: makeEventId(eventSeq++),
      type: "run.created",
      threadId,
      occurredAt: at,
      payload: run,
    });
    if (options?.withPrompt !== false) {
      const promptItem: OrchestrationV2TurnItem = {
        ...makeBaseItem(id, sec),
        type: "user_message",
        messageId: userMessageId,
        text: `Prompt for ${id}`,
        attachments: [],
        inputIntent: options?.status === "queued" ? "queued_turn" : "turn_start",
        createdBy: rng.chance(15) ? "agent" : "user",
        creationSource: "web",
        ...(rng.chance(15)
          ? {
              linkedPeer: {
                linkId: CommandId.make("link-1"),
                title: "Side chat",
                providerInstanceId: activeProvider,
              },
            }
          : {}),
      };
      applyEvent({
        id: makeEventId(eventSeq++),
        type: "turn-item.updated",
        threadId,
        occurredAt: at,
        payload: promptItem,
      });
    }
    return run;
  };

  // Seed 2 initial turns (one settled, one active) so activeTurnBoundary engages early.
  const firstRun = createNewRun({ status: "completed", promptSec: -30 });
  const firstReplyId = MessageId.make(`msg-asst-${firstRun.id}`);
  applyEvent({
    id: makeEventId(eventSeq++),
    type: "turn-item.updated",
    threadId,
    occurredAt: DateTime.makeUnsafe(isoAt(baseMs, -25)),
    payload: {
      ...makeBaseItem(firstRun.id, -25),
      type: "command_execution",
      input: "vp test",
      output: "ok",
      exitCode: 0,
    },
  });
  applyEvent({
    id: makeEventId(eventSeq++),
    type: "turn-item.updated",
    threadId,
    occurredAt: DateTime.makeUnsafe(isoAt(baseMs, -20)),
    payload: {
      ...makeBaseItem(firstRun.id, -20),
      type: "assistant_message",
      messageId: firstReplyId,
      text: "First answer",
      streaming: false,
    },
  });
  applyEvent({
    id: makeEventId(eventSeq++),
    type: "message.updated",
    threadId,
    occurredAt: DateTime.makeUnsafe(isoAt(baseMs, -20)),
    payload: {
      id: firstReplyId,
      threadId,
      runId: firstRun.id,
      nodeId: null,
      role: "assistant",
      text: "First answer",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: DateTime.makeUnsafe(isoAt(baseMs, -20)),
      updatedAt: DateTime.makeUnsafe(isoAt(baseMs, -20)),
    },
  });

  createNewRun({ status: "running", promptSec: 0 });

  for (let step = 0; step < steps; step++) {
    // Advance clock, occasionally step backwards to test clock-going-back!
    if (rng.chance(10)) {
      clockSec -= 5 + rng.int(40);
    } else {
      clockSec += 1 + rng.int(8);
    }
    const at = DateTime.makeUnsafe(isoAt(baseMs, clockSec));
    const activeRun = currentRun();
    const runId = activeRun?.id ?? null;

    const action = rng.int(34);
    switch (action) {
      case 0:
      case 1: {
        // Append or stream assistant_message (including blank -> non-blank, cutText)
        const existingIdx = proj.visibleTurnItems.findLastIndex(
          (r) => r.item.type === "assistant_message" && r.item.runId === runId && r.item.streaming,
        );
        if (existingIdx >= 0 && rng.chance(70)) {
          const row = proj.visibleTurnItems[existingIdx]!;
          if (row.item.type === "assistant_message") {
            const finish = rng.chance(25);
            const updated: OrchestrationV2TurnItem = {
              ...row.item,
              text: rng.chance(15) ? "" : `${row.item.text} w${step}`,
              streaming: !finish,
              status: finish ? "completed" : "running",
              updatedAt: at,
              completedAt: finish ? at : null,
              ...(finish && rng.chance(15) ? { cutText: "trimmed tail" } : {}),
            };
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: updated,
            });
          }
        } else {
          const msgId = MessageId.make(`msg-asst-${itemSeq}`);
          const streaming = rng.chance(70);
          const item: OrchestrationV2TurnItem = {
            ...makeBaseItem(runId),
            type: "assistant_message",
            messageId: msgId,
            text: rng.chance(20) ? "  " : `Reply ${step}`,
            streaming,
            status: streaming ? "running" : "completed",
            completedAt: streaming ? null : at,
          };
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: item,
          });
          if (rng.chance(50)) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "message.updated",
              threadId,
              occurredAt: at,
              payload: {
                id: msgId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: at,
                updatedAt: at,
              },
            });
          }
        }
        break;
      }
      case 2:
      case 3: {
        // Append or update command_execution / dynamic_tool / file_change / reasoning
        const kind = rng.int(5);
        if (kind === 0) {
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "command_execution",
              status: rng.pick(["running", "completed", "failed"] as const),
              input: rng.chance(10) ? "Preparing workspace" : `cmd-${step}`,
              output: `out-${step}`,
              exitCode: rng.chance(25) ? 1 : 0,
            },
          });
        } else if (kind === 1) {
          const toolChoice = rng.int(5);
          const toolItem: OrchestrationV2TurnItem =
            toolChoice === 0
              ? {
                  ...makeBaseItem(runId),
                  type: "dynamic_tool",
                  status: rng.pick(["running", "completed"] as const),
                  toolName: "t3-code.delegate_task",
                  input: { prompt: "sub" },
                  output: { taskId: `sub-${step}`, childThreadId: `child-${step}` },
                }
              : toolChoice === 1
                ? {
                    ...makeBaseItem(runId),
                    type: "dynamic_tool",
                    status: rng.pick(["running", "completed"] as const),
                    toolName: "show_card",
                    input: { title: "Review", actions: [{ label: "Go", reply: "Go" }] },
                    output: { ok: true },
                  }
                : toolChoice === 2
                  ? {
                      ...makeBaseItem(runId),
                      type: "dynamic_tool",
                      status: "completed",
                      toolName: "html_render",
                      input: {},
                      output: { htmlRender: { url: "https://example.test/a", title: "Page" } },
                    }
                  : {
                      ...makeBaseItem(runId),
                      type: "dynamic_tool",
                      status: rng.pick(["running", "completed", "failed"] as const),
                      toolName: "read_file",
                      input: { path: `/repo/f${step}.ts` },
                      output: `body-${step}`,
                    };
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: toolItem,
          });
        } else if (kind === 2) {
          const streaming = rng.chance(60);
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "reasoning",
              text: rng.chance(15) ? "" : `Thinking ${step}`,
              streaming,
              status: streaming ? "running" : "completed",
              completedAt: streaming ? null : at,
            },
          });
        } else if (kind === 3) {
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "file_change",
              fileName: `src/a${step}.ts`,
              ...(rng.chance(25)
                ? { linkedEdit: { linkId: "link-1", threadId: ThreadId.make("peer") } as never }
                : {}),
            },
          });
        } else {
          // Mutate an existing item in place (either last or random historical!)
          if (proj.turnItems.length > 0) {
            const idx = rng.chance(65) ? proj.turnItems.length - 1 : rng.int(proj.turnItems.length);
            const target = proj.turnItems[idx]!;
            let updated: OrchestrationV2TurnItem = target;
            if (target.type === "command_execution") {
              updated = {
                ...target,
                output: `${target.output}\nmore-${step}`,
                status: rng.pick(["running", "completed", "failed"] as const),
                updatedAt: at,
              };
            } else if (target.type === "dynamic_tool") {
              updated = {
                ...target,
                output: `updated-${step}`,
                status: rng.pick(["running", "completed", "failed"] as const),
                updatedAt: at,
              };
            } else if (target.type === "reasoning") {
              const streaming = rng.chance(50);
              updated = {
                ...target,
                text: `${target.text} more`,
                streaming,
                status: streaming ? "running" : "completed",
                updatedAt: at,
              };
            } else if (target.type === "assistant_message") {
              const streaming = rng.chance(50);
              updated = {
                ...target,
                text: rng.chance(20) ? "" : `${target.text} edit-${step}`,
                streaming,
                status: streaming ? "running" : rng.pick(["completed", "cancelled"] as const),
                updatedAt: at,
              };
            } else if (target.type === "subagent") {
              updated = {
                ...target,
                status: rng.pick(["running", "completed", "failed"] as const),
                result: rng.chance(50) ? `Result ${step}` : null,
                updatedAt: at,
              };
            }
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: updated,
            });
          }
        }
        break;
      }
      case 4: {
        // Older history loaded (prepend items & an older run in the middle of an answer!)
        const olderRunId = RunId.make(`older-run-${runSeq++}`);
        const olderSec = -1000 - step * 20;
        const olderAt = DateTime.makeUnsafe(isoAt(baseMs, olderSec));
        const olderOrd = 1 + step;
        const olderMsgId = MessageId.make(`older-msg-${olderRunId}`);
        const olderReplyId = MessageId.make(`older-reply-${olderRunId}`);
        const olderPrompt: OrchestrationV2TurnItem = {
          ...makeBaseItem(olderRunId, olderSec, olderOrd * 2),
          nodeId: null,
          type: "user_message",
          messageId: olderMsgId,
          text: `Older prompt ${step}`,
          attachments: [],
          inputIntent: "turn_start",
          createdBy: "user",
          creationSource: "web",
        };
        const olderReply: OrchestrationV2TurnItem = {
          ...makeBaseItem(olderRunId, olderSec + 2, olderOrd * 2 + 1),
          nodeId: null,
          type: "assistant_message",
          messageId: olderReplyId,
          text: `Older reply ${step}`,
          streaming: false,
        };
        const prepended: OrchestrationV2ProjectedTurnItem[] = [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: olderPrompt.id,
            item: olderPrompt,
          },
          {
            position: 1,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: olderReply.id,
            item: olderReply,
          },
        ];
        const combined = [...prepended, ...proj.visibleTurnItems].map((r, pos) => ({
          ...r,
          position: pos,
        }));
        proj = {
          ...proj,
          runs: [
            {
              id: olderRunId,
              threadId,
              ordinal: 0,
              providerInstanceId: activeProvider,
              modelSelection: { instanceId: activeProvider, model: "fixture" },
              providerThreadId: null,
              userMessageId: olderMsgId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: olderAt,
              startedAt: olderAt,
              completedAt: olderAt,
              checkpointId: null,
              contextHandoffId: null,
            },
            ...proj.runs,
          ],
          turnItems: [olderPrompt, olderReply, ...proj.turnItems],
          visibleTurnItems: combined,
        };
        if (rng.chance(50)) hasMoreHistory = false;
        stats.olderPagesLoaded++;
        break;
      }
      case 5: {
        // Undo / Rollback + edit-from-here (truncate) + new prompt with SAME run ordinal while running!
        if (activeRun) {
          const rolledOrdinal = activeRun.ordinal;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "run.updated",
            threadId,
            occurredAt: at,
            payload: { ...activeRun, status: "rolled_back", completedAt: at },
          });
          if (rng.chance(40) && proj.visibleTurnItems.length > 2) {
            // Simulate edit-from-here / undo truncating tail items before redoing
            const keep = Math.max(2, proj.visibleTurnItems.length - 1 - rng.int(3));
            proj = {
              ...proj,
              visibleTurnItems: proj.visibleTurnItems.slice(0, keep),
            };
          }
          if (rng.chance(75)) {
            createNewRun({ ordinal: rolledOrdinal, status: "running" });
          }
          stats.rollbacksSeen++;
        }
        break;
      }
      case 6: {
        // Finish current run and optionally capture checkpoint & start next run
        if (activeRun && activeRun.status === "running") {
          const nextStatus = rng.pick(["completed", "failed", "interrupted", "cancelled"] as const);
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "run.updated",
            threadId,
            occurredAt: at,
            payload: { ...activeRun, status: nextStatus, completedAt: at },
          });
          if (nextStatus === "completed" && rng.chance(70)) {
            const cp: OrchestrationV2Checkpoint = {
              id: CheckpointId.make(`cp-${checkpointSeq++}`),
              scopeId: CheckpointScopeId.make("scope-1"),
              threadId,
              runId: activeRun.id,
              nodeId: NodeId.make("cp-node"),
              parentCheckpointId: null,
              ordinalWithinScope: checkpointSeq,
              appRunOrdinal: activeRun.ordinal,
              ref: CheckpointRef.make(`refs/cp/${checkpointSeq}`),
              status: "ready",
              files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
              capturedAt: at,
            };
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "checkpoint.captured",
              threadId,
              occurredAt: at,
              payload: cp,
            });
          }
          // Possibly mark unread right after completing!
          if (rng.chance(25)) {
            lastVisitedAt = new Date(DateTime.toEpochMillis(at) - 1).toISOString();
          }
        } else {
          createNewRun({ status: "running" });
        }
        break;
      }
      case 7: {
        // Switch providers with the handoff before or after the prompt.
        activeProvider = rng.pick(providers);
        const nextRunId = RunId.make(`run-${runSeq++}`);
        const handoffItem: OrchestrationV2TurnItem = {
          ...makeBaseItem(nextRunId),
          type: "handoff",
          contextHandoffId: ContextHandoffId.make(`ho-${step}`),
          fromProviderThreadIds: [],
          toProviderThreadId: ProviderThreadId.make(`pth-${step}`),
          fromProviderInstanceIds: [],
          toProviderInstanceId: activeProvider,
          strategy: "full_thread_summary",
          summary: "Switched provider",
        };
        const beforePrompt = rng.chance(50);
        if (beforePrompt) {
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: handoffItem,
          });
        }
        const ordinal = runOrdinalCounter++;
        const userMessageId = MessageId.make(`msg-user-${nextRunId}`);
        providerByRunId = new Map(providerByRunId).set(nextRunId, activeProvider);
        applyEvent({
          id: makeEventId(eventSeq++),
          type: "run.created",
          threadId,
          occurredAt: at,
          payload: {
            id: nextRunId,
            threadId,
            ordinal,
            providerInstanceId: activeProvider,
            modelSelection: { instanceId: activeProvider, model: "fixture" },
            providerThreadId: null,
            userMessageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: at,
            startedAt: at,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        applyEvent({
          id: makeEventId(eventSeq++),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...makeBaseItem(nextRunId),
            type: "user_message",
            messageId: userMessageId,
            text: `After handoff ${step}`,
            attachments: [],
            inputIntent: "turn_start",
            createdBy: "user",
            creationSource: "web",
          },
        });
        if (!beforePrompt) {
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: handoffItem,
          });
        }
        break;
      }
      case 8: {
        // Queued / steered / optimistic (including commit and server refusal!)
        const sub = rng.int(5);
        if (sub === 0) {
          // Add optimistic message
          const optId = MessageId.make(`opt-${step}`);
          optimisticMessages = optimisticMessages.concat({
            id: optId,
            role: "user",
            text: `Optimistic ${step}`,
            runId: null,
            streaming: false,
            createdAt: isoAt(baseMs, clockSec),
            updatedAt: isoAt(baseMs, clockSec),
            inputIntent: rng.chance(30) ? "queued_turn" : "turn_start",
          });
        } else if (sub === 1 && optimisticMessages.length > 0) {
          // Server refuses optimistic message -> drop it!
          optimisticMessages = optimisticMessages.slice(0, -1);
        } else if (sub === 4 && optimisticMessages.length > 0 && runId) {
          // Server accepts optimistic message -> commit its user_message item, then clear optimistic
          const accepted = optimisticMessages[0]!;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "user_message",
              messageId: accepted.id,
              text: accepted.text,
              attachments: [],
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "web",
            },
          });
          if (rng.chance(50)) optimisticMessages = optimisticMessages.slice(1);
        } else if (sub === 2 && runId) {
          // Steer or agentWasWaiting message
          const steerMsgId = MessageId.make(`steer-${step}`);
          const agentWasWaiting = rng.chance(40);
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "user_message",
              messageId: steerMsgId,
              text: `Steer ${step}`,
              attachments: [],
              inputIntent: rng.pick(["steer", "promoted_queued_to_steer"] as const),
              ...(agentWasWaiting ? { agentWasWaiting: true as const } : {}),
              createdBy: "user",
              creationSource: "web",
            },
          });
        } else if (runId) {
          // Toggle queuedMessageIds
          const userItems = proj.visibleTurnItems.filter((r) => r.item.type === "user_message");
          if (userItems.length > 0 && rng.chance(50)) {
            const picked = rng.pick(userItems).item;
            if (picked.type === "user_message") {
              queuedMessageIds = queuedMessageIds.includes(picked.messageId)
                ? queuedMessageIds.filter((id) => id !== picked.messageId)
                : queuedMessageIds.concat(picked.messageId);
            }
          } else {
            queuedMessageIds = [];
          }
        }
        break;
      }
      case 9: {
        // Toggle folds opened by hand before and during a turn
        if (proj.runs.length > 0 && rng.chance(50)) {
          const r = rng.pick(proj.runs).id;
          const next = new Set(expandedRunIdsA);
          if (next.has(r)) next.delete(r);
          else next.add(r);
          expandedRunIdsA = next;
        }
        if (proj.attempts.length > 0 && rng.chance(50)) {
          const a = rng.pick(proj.attempts).id;
          const next = new Set(expandedAttemptIdsA);
          if (next.has(a)) next.delete(a);
          else next.add(a);
          expandedAttemptIdsA = next;
        }
        if (proj.visibleTurnItems.length > 0 && rng.chance(50)) {
          const item = rng.pick(proj.visibleTurnItems).item;
          const g = `work-group:${item.id}`;
          const next = new Set(expandedWorkGroupIdsA);
          if (next.has(g)) next.delete(g);
          else next.add(g);
          expandedWorkGroupIdsA = next;
        }
        break;
      }
      case 10: {
        // Day change at midnight / clock jump / visit watermark / hasMoreHistory
        const sub = rng.int(4);
        if (sub === 0) {
          // Advance or rewind `now` across midnight!
          nowDate = new Date(nowDate.getTime() + (rng.chance(30) ? -86_400_000 : 86_400_000));
        } else if (sub === 1) {
          lastVisitedAt = rng.chance(20) ? null : isoAt(baseMs, clockSec - rng.int(60));
        } else if (sub === 2) {
          openedAt = isoAt(baseMs, clockSec + rng.int(30) - 10);
        } else {
          hasMoreHistory = !hasMoreHistory;
        }
        break;
      }
      case 11: {
        // Modes: discord, casualVoice, botChat, liveThoughts, rollback, worktreeSetup, runless
        const sub = rng.int(8);
        if (sub === 0) discordA = !discordA;
        else if (sub === 1) casualVoice = !casualVoice;
        else if (sub === 2) botChat = !botChat;
        else if (sub === 3) liveThoughts = !liveThoughts;
        else if (sub === 4) supportsConversationRollback = !supportsConversationRollback;
        else if (sub === 5) {
          runlessWorkActive = !runlessWorkActive;
          if (runlessWorkActive) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(null),
                type: "command_execution",
                status: rng.pick(["running", "completed"] as const),
                input: `runless-${step}`,
                output: "ok",
                exitCode: 0,
              },
            });
          }
        } else if (sub === 6 && proj.runs.length > 0) {
          // Update the provider for an existing run.
          const r = rng.pick(proj.runs);
          providerByRunId = new Map(providerByRunId).set(r.id, rng.pick(providers));
        } else {
          worktreeSetup = worktreeSetup
            ? null
            : ({
                phase: "running",
                startedAt: isoAt(baseMs, clockSec),
                stages: [],
              } as unknown as WorktreeSetupSnapshot);
        }
        break;
      }
      case 12: {
        // Subagents, thread_created, secret_request, notification (monitor/secret/restart)
        const sub = rng.int(5);
        if (sub === 0 && runId) {
          const subId = NodeId.make(`sub-${step}`);
          const childId = ThreadId.make(`child-${step}`);
          const subagent: OrchestrationV2Subagent = {
            id: subId,
            threadId,
            runId,
            parentNodeId: NodeId.make("root"),
            createdBy: "agent",
            origin: "app_owned",
            childThreadId: childId,
            providerThreadId: null,
            nativeTaskRef: null,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: activeProvider,
            status: rng.pick(["running", "completed"] as const),
            prompt: "Do work",
            result: null,
            startedAt: at,
            updatedAt: at,
            completedAt: null,
          } as OrchestrationV2Subagent;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "subagent.updated",
            threadId,
            occurredAt: at,
            payload: subagent,
          });
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "subagent",
              origin: "app_owned",
              childThreadId: childId,
              subagentId: subId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: activeProvider,
              prompt: "Do work",
              result: null,
              status: subagent.status,
            },
          });
        } else if (sub === 1 && runId) {
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "thread_created",
              createdThreadId: ThreadId.make(`side-${step}`),
              createdThreadTitle: `Side ${step}`,
            } as unknown as OrchestrationV2TurnItem,
          });
        } else if (sub === 2 && runId) {
          const cardId = TurnItemId.make(`secret-${step}`);
          const saved = rng.chance(50);
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              id: cardId,
              type: "secret_request",
              label: "API_KEY",
              reason: "test",
              delivery: "env",
              secretStatus: saved ? "saved" : "pending",
              ...(rng.chance(50) ? { apiKey: { name: "API_KEY" } } : {}),
            } as unknown as OrchestrationV2TurnItem,
          });
          if (saved && rng.chance(60)) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                id: TurnItemId.make(
                  `turn-item:message:${encodeURIComponent(`message:secret-request-answer:${cardId}`)}`,
                ),
                type: "notification",
                source: { kind: "system" },
                outcome: "updated",
                summary: "Saved API_KEY",
              } as unknown as OrchestrationV2TurnItem,
            });
          }
        } else if (sub === 3 && runId) {
          // Monitor notification update
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              type: "notification",
              source: { kind: "monitor", monitorId: "mon-1", label: "Build" },
              outcome: "updated",
              summary: `Build check ${step}`,
            } as unknown as OrchestrationV2TurnItem,
          });
        } else if (runId) {
          // Restart notice + optional continuation
          const noticeId = TurnItemId.make(`rn-${step}:signal:server-restart`);
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: {
              ...makeBaseItem(runId),
              id: noticeId,
              type: "system_notice",
              message: "The server shut down before this turn finished.",
            },
          });
          if (rng.chance(50)) {
            const contRun = createNewRun({
              status: "running",
              restartContinuationOfRunId: runId,
              withPrompt: false,
            });
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(contRun.id),
                id: TurnItemId.make(
                  `turn-item:message:${encodeURIComponent(`message:restart-continuation:${runId}`)}`,
                ),
                type: "notification",
                source: { kind: "system" },
                outcome: "updated",
                summary: "SSHCode restarted and resumed this turn",
              } as unknown as OrchestrationV2TurnItem,
            });
          }
        }
        break;
      }
      case 13: {
        // Attempts & nodes (new attempt, supersede previous attempt)
        if (runId) {
          const rootId = NodeId.make(`node-${nodeSeq++}`);
          const prevAttempts = proj.attempts.filter(
            (a) => a.runId === runId && a.status === "running",
          );
          for (const prev of prevAttempts) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "run-attempt.updated",
              threadId,
              occurredAt: at,
              payload: { ...prev, status: "superseded", completedAt: at },
            });
          }
          const attempt: OrchestrationV2RunAttempt = {
            id: RunAttemptId.make(`att-${attemptSeq++}`),
            runId,
            attemptOrdinal: proj.attempts.length + 1,
            rootNodeId: rootId,
            providerInstanceId: activeProvider,
            providerThreadId: ProviderThreadId.make("pt-1"),
            providerTurnId: null,
            reason: "retry",
            status: "running",
            startedAt: at,
            completedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: rootId,
            threadId,
            runId,
            rootNodeId: rootId,
            parentNodeId: null,
            kind: "turn",
            status: "running",
            startedAt: at,
            updatedAt: at,
            completedAt: null,
          } as unknown as OrchestrationV2ExecutionNode;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "run-attempt.created",
            threadId,
            occurredAt: at,
            payload: attempt,
          });
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "node.updated",
            threadId,
            occurredAt: at,
            payload: node,
          });
        }
        break;
      }
      case 14: {
        // User input request & runtime request resolution (tests createQuestionHistoryProjector!)
        if (runId) {
          const reqId = RuntimeRequestId.make(`req-${requestSeq++}`);
          const questionItem: OrchestrationV2TurnItem = {
            ...makeBaseItem(runId),
            type: "user_input_request",
            requestId: reqId,
            questions: [{ id: "q1", header: "Q1", question: "Pick one?", options: [] }],
          } as unknown as OrchestrationV2TurnItem;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: questionItem,
          });
          const resolved = rng.chance(60);
          const req: OrchestrationV2RuntimeRequest = {
            id: reqId,
            threadId,
            runId,
            kind: "user_input",
            status: resolved ? "resolved" : "pending",
            createdAt: at,
            updatedAt: at,
            responseCapability: { type: "live" },
            ...(resolved ? { answers: { q1: "Yes" } } : {}),
          } as unknown as OrchestrationV2RuntimeRequest;
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "runtime-request.updated",
            threadId,
            occurredAt: at,
            payload: req,
          });
          if (resolved && rng.chance(50)) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                type: "user_message",
                messageId: MessageId.make(`async-answer:${reqId}`),
                text: "Yes",
                attachments: [],
                inputIntent: "turn_start",
                createdBy: "user",
                creationSource: "web",
              },
            });
          }
        }
        break;
      }
      case 15: {
        // Reconnect that replaces the ENTIRE projection with fresh object copies!
        stats.reconnectsSeen++;
        proj = {
          ...proj,
          runs: proj.runs.map((r) => ({ ...r })),
          attempts: proj.attempts.map((a) => ({ ...a })),
          nodes: proj.nodes.map((n) => ({ ...n })),
          subagents: proj.subagents.map((s) => ({ ...s })),
          messages: proj.messages.map((m) => ({ ...m })),
          plans: proj.plans.map((p) => ({ ...p })),
          runtimeRequests: proj.runtimeRequests.map((r) => ({ ...r })),
          checkpoints: proj.checkpoints.map((c) => ({ ...c })),
          turnItems: proj.turnItems.map((i) => ({ ...i })),
          visibleTurnItems: proj.visibleTurnItems.map((r) => ({ ...r, item: { ...r.item } })),
        };
        break;
      }
      case 16: {
        // Proposed plan / todo_list / compaction / interrupt / cut notice
        if (runId) {
          const sub = rng.int(5);
          if (sub === 0) {
            const pId = PlanId.make(`plan-${planSeq++}`);
            const plan: OrchestrationV2PlanArtifact = {
              id: pId,
              threadId,
              runId,
              kind: "proposed_plan",
              status: "active",
              markdown: `# Plan ${step}`,
              steps: [],
              updatedAt: at,
            } as unknown as OrchestrationV2PlanArtifact;
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "plan.updated",
              threadId,
              occurredAt: at,
              payload: plan,
            });
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                type: "proposed_plan",
                planId: pId,
                markdown: `# Plan ${step}`,
              } as unknown as OrchestrationV2TurnItem,
            });
          } else if (sub === 1) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                type: "compaction",
                status: rng.pick(["running", "completed"] as const),
                driver: null,
                summary: `Compacted ${step}`,
              },
            });
          } else if (sub === 2) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                type: "run_interrupt_request",
                reason: "user",
              } as unknown as OrchestrationV2TurnItem,
            });
            if (rng.chance(60)) {
              applyEvent({
                id: makeEventId(eventSeq++),
                type: "turn-item.updated",
                threadId,
                occurredAt: at,
                payload: {
                  ...makeBaseItem(runId),
                  type: "run_interrupt_result",
                  outcome: "interrupted",
                } as unknown as OrchestrationV2TurnItem,
              });
            }
          } else if (sub === 3) {
            // Antigravity cut notice for an assistant message
            const asst = proj.visibleTurnItems.findLast((r) => r.item.type === "assistant_message");
            if (asst && asst.item.type === "assistant_message") {
              applyEvent({
                id: makeEventId(eventSeq++),
                type: "turn-item.updated",
                threadId,
                occurredAt: at,
                payload: {
                  ...makeBaseItem(asst.item.runId),
                  id: TurnItemId.make(`${ASSISTANT_TURN_FRAMING_NOTICE_PREFIX}${asst.item.id}`),
                  type: "system_notice",
                  message: "Trimmed framing",
                },
              });
            }
          } else {
            // Anchored message
            anchoredMessages = rng.chance(50)
              ? anchoredMessages.concat({
                  id: MessageId.make(`anchored-${step}`),
                  role: "user",
                  text: `Anchored ${step}`,
                  runId: null,
                  streaming: false,
                  createdAt: isoAt(baseMs, clockSec - 15),
                  updatedAt: isoAt(baseMs, clockSec - 15),
                })
              : [];
          }
        }
        break;
      }
      case 17: {
        // Multiple rapid events coalesced BEFORE client renders!
        if (runId) {
          const item: OrchestrationV2TurnItem = {
            ...makeBaseItem(runId),
            type: "assistant_message",
            messageId: MessageId.make(`burst-${step}`),
            text: "a",
            streaming: true,
            status: "running",
            completedAt: null,
          };
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: item,
          });
          applyEvent({
            id: makeEventId(eventSeq++),
            type: "turn-item.updated",
            threadId,
            occurredAt: at,
            payload: { ...item, text: "ab", updatedAt: at },
          });
          if (rng.chance(50)) {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...item,
                text: "abc",
                streaming: false,
                status: "completed",
                completedAt: at,
              },
            });
          }
        }
        break;
      }
      default: {
        // Ordinary streaming chunk / tool append / replace via replaceVisibleTurnItem
        if (runId && proj.visibleTurnItems.length > 0 && rng.chance(50)) {
          const idx = proj.visibleTurnItems.length - 1;
          const row = proj.visibleTurnItems[idx]!;
          if (row.item.type === "assistant_message" && row.item.streaming) {
            proj = {
              ...proj,
              visibleTurnItems: replaceVisibleTurnItem(proj.visibleTurnItems, idx, {
                ...row,
                item: { ...row.item, text: `${row.item.text}.`, updatedAt: at },
              }),
            };
          } else {
            applyEvent({
              id: makeEventId(eventSeq++),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...makeBaseItem(runId),
                type: "command_execution",
                status: rng.pick(["running", "completed"] as const),
                input: `echo ${step}`,
                output: `${step}`,
                exitCode: 0,
              },
            });
          }
        } else {
          createNewRun({ status: "running" });
        }
        break;
      }
    }

    // 1. Verify orchestrationV2Projection incremental selections & indexes against fresh scans
    const tag = `seed=${seed} step=${step} action=${action}`;
    assertSame(
      projectedUserActions(proj.turnItems),
      proj.turnItems.filter((i) => i.type === "run_interrupt_request" || i.type === "user_message"),
      `userActions ${tag}`,
    );
    assertSame(
      projectedPlanItems(proj.turnItems),
      proj.turnItems.filter((i) => i.type === "proposed_plan" || i.type === "todo_list"),
      `planItems ${tag}`,
    );
    assertSame(
      backgroundWorkCandidates(proj.turnItems),
      proj.turnItems.filter(
        (i) =>
          i.type === "subagent" ||
          ((i.type === "command_execution" || i.type === "dynamic_tool") &&
            isOrchestrationV2WorkActive(i.status)),
      ),
      `background ${tag}`,
    );
    if (proj.visibleTurnItems.length > 0) {
      const sampleItem = proj.visibleTurnItems[rng.int(proj.visibleTurnItems.length)]!;
      const expectedItem =
        proj.turnItems.find((i) => i.id === sampleItem.sourceItemId) ??
        proj.visibleTurnItems.find((r) => r.sourceItemId === sampleItem.sourceItemId)?.item;
      assertSame(
        findProjectedTurnItem(proj, sampleItem.sourceItemId),
        expectedItem,
        `findTurnItem ${tag}`,
      );
    }
    if (proj.subagents.length > 0) {
      const s = proj.subagents[rng.int(proj.subagents.length)]!;
      assertSame(
        findProjectedSubagent(proj.subagents, s.id),
        proj.subagents.find((c) => c.id === s.id),
        `findSubagent ${tag}`,
      );
      if (findLatestProjectedSubagent(proj.subagents, s.id, s.childThreadId) === undefined) {
        expect(
          findLatestProjectedSubagent(proj.subagents, s.id, s.childThreadId),
          `findLatestSubagent ${tag}`,
        ).toBeDefined();
      }
    }
    if (proj.messages.length > 0) {
      const m = proj.messages[rng.int(proj.messages.length)]!;
      assertSame(
        findProjectedMessage(proj.messages, m.id),
        proj.messages.find((c) => c.id === m.id),
        `findMessage ${tag}`,
      );
    }

    // 2. Verify question history projector (incremental vs fresh)
    const hydratedRows = questionProjector(proj);
    const freshHydratedRows = createQuestionHistoryProjector()(proj);
    assertSame(hydratedRows, freshHydratedRows, `questionHistory ${tag}`);

    // 3. Verify checkpoint / turn diff summaries (incremental vs fresh)
    const turnDiffSummaries = summarizeCheckpoints(proj);
    const freshTurnDiffSummaries = deriveThreadCheckpointSummaries(proj);
    assertSame(turnDiffSummaries, freshTurnDiffSummaries, `turnDiffSummaries ${tag}`);

    // 4. Verify visible user items projection (incremental vs fresh)
    visibleUsersProj = projectVisibleUserItems(
      { visibleTurnItems: hydratedRows },
      visibleUsersProj,
    );
    assertSame(
      visibleUsersProj.items,
      projectVisibleUserItems({ visibleTurnItems: freshHydratedRows }, null).items,
      `visibleUsers ${tag}`,
    );

    // 5. Verify timeline entries (incremental vs fresh)
    const entriesInput: TimelineEntriesInput = {
      visibleTurnItems: hydratedRows,
      optimisticMessages,
      anchoredMessages,
      attachmentUrlById,
      attempts: proj.attempts,
      nodes: proj.nodes,
      plans: proj.plans,
      queuedMessageIds,
      liveThoughts,
    };
    entriesProj = deriveTimelineEntriesFromVisibleTurnItemsWithState(entriesInput, entriesProj);
    const freshEntries = deriveTimelineEntriesFromVisibleTurnItems({
      ...entriesInput,
      visibleTurnItems: freshHydratedRows,
    });
    assertSame(entriesProj.entries, freshEntries, `timelineEntries ${tag}`);

    // 6. Verify MessagesTimeline rows (Window A & Window B) against fresh
    const latestRunEntity = proj.runs.at(-1) ?? null;
    const latestRun = latestRunEntity
      ? {
          runId: latestRunEntity.id,
          status: latestRunEntity.status,
          startedAt: latestRunEntity.startedAt
            ? DateTime.formatIso(latestRunEntity.startedAt)
            : null,
          completedAt: latestRunEntity.completedAt
            ? DateTime.formatIso(latestRunEntity.completedAt)
            : null,
        }
      : null;
    const runningRunId =
      latestRunEntity &&
      (latestRunEntity.status === "running" ||
        latestRunEntity.status === "starting" ||
        latestRunEntity.status === "waiting")
        ? latestRunEntity.id
        : null;
    const isWorking = runningRunId !== null;
    const runsProp = proj.runs.map((r) => ({
      id: r.id,
      status: r.status,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      restartContinuationOfRunId: r.restartContinuationOfRunId,
    }));

    const rowsInputA = {
      timelineEntries: entriesProj.entries,
      latestRun,
      runs: runsProp,
      runningRunId,
      expandedRunIds: expandedRunIdsA,
      expandedAttemptIds: expandedAttemptIdsA,
      expandedWorkGroupIds: expandedWorkGroupIdsA,
      isWorking,
      runlessWorkActive,
      activeTurnStartedAt: latestRun?.startedAt ?? null,
      turnDiffSummaries,
      supportsConversationRollback,
      worktreeSetup,
      botChat,
    };
    const prevBoundary = rowsProjA?.boundary;
    rowsProjA = deriveMessagesTimelineRowsWithState(rowsInputA, rowsProjA);
    if (prevBoundary && rowsProjA.boundary === prevBoundary) stats.boundaryReuses++;
    if (entriesProj.entries.some((e) => e.kind === "agent-card")) stats.agentCardsSeen++;
    const freshRowsA = deriveMessagesTimelineRows({
      ...rowsInputA,
      timelineEntries: freshEntries,
      turnDiffSummaries: freshTurnDiffSummaries,
    });
    assertSame(rowsProjA.rows, freshRowsA, `rowsA ${tag}`);

    // Window B: different disclosure state on same entries
    if (rng.chance(30) && proj.runs.length > 0) {
      const r = rng.pick(proj.runs).id;
      const next = new Set(expandedRunIdsB);
      if (next.has(r)) next.delete(r);
      else next.add(r);
      expandedRunIdsB = next;
    }
    const rowsInputB = { ...rowsInputA, expandedRunIds: expandedRunIdsB };
    rowsProjB = deriveMessagesTimelineRowsWithState(rowsInputB, rowsProjB);
    const freshRowsB = deriveMessagesTimelineRows({
      ...rowsInputB,
      timelineEntries: freshEntries,
      turnDiffSummaries: freshTurnDiffSummaries,
    });
    assertSame(rowsProjB.rows, freshRowsB, `rowsB ${tag}`);

    // 7. Verify decorations (Window A & Window B — including calling decorate twice on same projection!)
    const decorateOptsA = {
      now: nowDate,
      lastVisitedAt,
      openedAt,
      discord: discordA,
      casualVoice,
      preserveWorkingRow: worktreeSetup !== null,
      hasMoreHistory,
      timelineEntries: entriesProj.entries,
      providerByRunId,
      runs: runsProp,
    };
    const decA = decorateMessagesTimelineRows(rowsProjA.rows, decorateOptsA, rowsProjA);
    const freshDecA = decorateMessagesTimelineRows(freshRowsA, {
      ...decorateOptsA,
      timelineEntries: freshEntries,
    });
    assertSame(decA, freshDecA, `decorateA ${tag}`);

    // Second window reading the same projection with different display options
    const decorateOptsB = {
      ...decorateOptsA,
      discord: discordB,
      now: new Date(nowDate.getTime() + 86_400_000),
      lastVisitedAt: lastVisitedAt ? null : isoAt(baseMs, -5),
      hasMoreHistory: !hasMoreHistory,
    };
    const decBOnA = decorateMessagesTimelineRows(rowsProjA.rows, decorateOptsB, rowsProjA);
    const freshDecBOnA = decorateMessagesTimelineRows(freshRowsA, {
      ...decorateOptsB,
      timelineEntries: freshEntries,
    });
    assertSame(decBOnA, freshDecBOnA, `decorateBOnA ${tag}`);

    // 8. Verify timelineFindTarget against fresh for settled AND active entries
    if (entriesProj.entries.length > 0) {
      const targetEntry = entriesProj.entries[rng.int(entriesProj.entries.length)]!;
      const incTarget = timelineFindTarget(rowsProjA, targetEntry.id);
      const freshTarget = {
        entryId: targetEntry.id,
        attemptId: targetEntry.attempt?.id,
        runId:
          targetEntry.kind === "work" || targetEntry.kind === "event"
            ? timelineEntryTurnFoldRunId(
                { ...rowsInputA, timelineEntries: freshEntries },
                targetEntry.id,
              )
            : null,
      };
      assertSame(incTarget, freshTarget, `findTarget ${tag} entry=${targetEntry.id}`);
    }
  }
}

describe("incremental timeline equivalence", () => {
  const sequenceCount = Number(process.env.TIMELINE_FUZZ_SEEDS ?? 140);
  const stepsPerSequence = Number(process.env.TIMELINE_FUZZ_STEPS ?? 20);

  it(`matches a fresh build across ${sequenceCount} randomized sequences`, () => {
    const stats: FuzzStats = {
      boundaryReuses: 0,
      agentCardsSeen: 0,
      rollbacksSeen: 0,
      olderPagesLoaded: 0,
      reconnectsSeen: 0,
    };
    for (let seed = 1; seed <= sequenceCount; seed++) {
      runSequence(seed, stepsPerSequence, stats);
    }
    expect(stats.boundaryReuses).toBeGreaterThan(0);
    expect(stats.agentCardsSeen).toBeGreaterThan(0);
    expect(stats.rollbacksSeen).toBeGreaterThan(0);
    expect(stats.olderPagesLoaded).toBeGreaterThan(0);
    expect(stats.reconnectsSeen).toBeGreaterThan(0);
  });
});
