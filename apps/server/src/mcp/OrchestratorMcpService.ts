import {
  agentTargetOptions,
  antigravitySuffixedModel,
  invalidOptionSelections,
  namedReasoningMode,
} from "./agentEffort.ts";
import {
  carriedModelOptions,
  makeThreadModelUpdates,
  modelEditDescription,
} from "./threadModelUpdate.ts";
import { inheritedChatTools } from "@t3tools/shared/agentTools";
import {
  isRemoteLink,
  LINK_ATTACHED_SEND_NOTICE,
  reachesOtherPerson,
  linkPeerTitle,
  LINK_PEER_REPLY_NOTICE,
  LINK_PEER_RESTART_DENIED,
  LINK_PEER_TEXT_ONLY,
  linksOf,
  remoteLinkAddress,
  sharedLink,
} from "../orchestration-v2/ThreadLinks.ts";
import { loadStateFile } from "../persistence/stateFile.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import { accountAcceptsModel, usageWindowsForModel } from "@t3tools/shared/accountBalance";
import { formatCompactUsageBalance } from "@t3tools/shared/usageLimits";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { accountUnavailable, heldAsBackup } from "../provider/accountAvailability.ts";
import { accountRefusal, providerConstraints } from "../provider/accountRefusal.ts";
import * as AccountLoadService from "../provider/AccountLoadService.ts";
import { pickDelegatedAccount } from "../provider/delegatedAccount.ts";
import { otherPlanNote } from "../provider/siblingAccount.ts";
import { providerDataUse, trainingNotice } from "./providerDataUse.ts";
import { modelFailureNote, modelFailureNotice } from "../provider/modelFailures.ts";
import { snapshotNotice } from "../git/ParentEditsSnapshot.ts";
import { pendingTaskNeeds, pendingTaskRequests } from "./pendingTaskRequests.ts";
import { captureCallerSteer, raceWithSteer, STEER_NOTICE } from "./McpSteerWait.ts";
import {
  resolveTaskReference,
  encodeRequestPart,
  taskReference,
  withTaskReference,
} from "../orchestration-v2/taskReference.ts";
import {
  runtimeModeRank,
  interactionModeRank,
  resolveRuntimeMode,
  resolveInteractionMode,
} from "./delegationModes.ts";
import * as AutoModel from "../modelRouting/AutoModel.ts";
import { hearingNeeded, readsAudioVideoFiles } from "../modelRouting/hearing.ts";
import * as ModelRoutingHook from "../modelRouting/ModelRoutingHook.ts";
import * as WorkflowsService from "../workflows/WorkflowsService.ts";
import { registerWorkflowsDelegate } from "../workflows/workflowsBeta.ts";
import { SubagentRankings } from "../subagentRankings/SubagentRankings.ts";
import type { RecordedGrade } from "../subagentRankings/records.ts";
import { modelRankingFamily, modelRankingSelectionKey } from "@t3tools/shared/modelRankings";
import {
  activeProviderFailure,
  failureModels,
  rememberedAccountFailure,
  CommandId,
  type ChatAttachment,
  RunId,
  isProviderAvailable,
  isOverviewThreadId,
  MessageId,
  type ModelPreferences,
  type ModelSelection,
  type OrchestratorMcpTaskGrades,
  type OrchestratorMcpGradesResult,
  SubagentGrade,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type WorkflowsError,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentRole,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2WorkspacePreparation,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  OrchestratorMcpFailure,
  userInputWhenIsValid,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpProviderCapability,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpCouncilInput,
  type OrchestratorMcpCouncilResult,
  type OrchestratorMcpDelegateTaskInput,
  type WorkflowContextRecord,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpAskUserInput,
  type OrchestratorMcpAskUserResult,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  SCHEDULED_TASK_HELD,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpTaskTeamEntry,
  type OrchestratorMcpTaskTeamResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  ProjectId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadReference,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTaskListRunsInput,
  type ScheduledTaskListRunsResult,
  type ScheduledTaskPreviewWebhookInput,
  type ScheduledTaskPreviewWebhookResult,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  type AutoModelWhy,
  type ThreadAutoModel,
  ThreadId,
  isOrchestrationV2WorkActive,
  isModelScopeQwenInstanceId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  backgroundWorkHoldsCompletion,
  hasPendingBackgroundSubagent,
  threadSendMessageId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { isAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import {
  isModelHidden,
  replaceHiddenModel,
  selectionMayBeHidden,
} from "@t3tools/shared/listedModels";
import {
  nativeHarnessModelSelection,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { titleFromText } from "@t3tools/shared/secretText";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isTeamBoardNoteMessageId } from "@t3tools/shared/teamBoardNote";
import {
  answeringRun,
  delegatedTaskProgressForTask,
  WAITING_FOR_INTERNET,
  delegatedTaskRuns,
  followupRunsByMessage,
  readWithLimitedRunsHeld,
} from "../orchestration-v2/DelegatedTaskProgress.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import { makeRepeatChecks } from "./repeatChecks.ts";
import {
  type DelegateTaskDetails,
  delegateAttemptKey,
  reusedTaskKey,
  changedTaskWorkspace,
  noWorktreeRefusalMessage,
  clipSummary,
  MAX_SUMMARY_BYTES,
} from "./delegateTaskDetails.ts";
import { commitKey, makeCheckoutReads } from "./delegateCheckout.ts";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import {
  isBotThread,
  registerAgentBehavior,
  registerGradingEnabled,
  registerRankedTaskKinds,
  registerRouterActive,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { agentBehaviorLevels, DEFAULT_AGENT_BEHAVIOR } from "@t3tools/contracts";
import { rankedModelRankingKinds } from "@t3tools/shared/modelRankings";

import { withAttachmentPaths } from "../orchestration-v2/ContextHandoffService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  isLeadManagedTask,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionTimelinePage,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  EARLIER_REPLY_SEPARATOR,
  EMPTY_CHILD_RESULT_TEXT,
  delegatedTaskEarlierRuns,
  delegatedTaskResult,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { singleToolOutput } from "@t3tools/provider-core/server/toolOutput";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import { subagentLabel } from "../orchestration-v2/NotificationMailbox.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { linkedSenderLabel } from "@t3tools/provider-core/server/linkedPeerText";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { forkParked } from "../serverActivation.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import {
  allowedThreadIdsForCaller,
  assertTargetWithinLimits,
  ATTACHED_SEND_ALREADY_USED,
  type AttachedChat,
  attachedChatClosed,
  callerAttachmentAccess,
  callerThreadAccess,
  isTargetAllowedForCaller,
  mayStillRead,
  missingChat,
  refuseLinkedPeerTask,
  refuseLinkedSubagentPeer,
  refuseOutsideLinkedTree,
  refuseRestrictedCaller,
  refuseScheduledTaskOutsideTree,
  requireAttachedChatOpen,
  requireOwnerAttachedChat,
  resolveTaskThreadReference,
  sendFailure,
  LINKED_CREATE_THREAD_DENIED,
  LINKED_SCHEDULED_TASK_DENIED,
  LINKED_WEBHOOK_DENIED,
  TURN_ENDED,
  unavailable,
  UNKNOWN_PROJECT_MESSAGE,
} from "./threadAccess.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { isSameSchedule } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientRuntimeModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import { makeChatKeyScope } from "../secrets/ChatKeyScope.ts";
import { replacesConnect, type ConnectRequests } from "../secrets/ConnectRequest.ts";
import {
  cardText,
  sameSecretCard,
  secretCardId,
  secretCardRequestId,
  type SecretCard,
} from "../secrets/SecretCards.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import {
  collectUsageLimits,
  incidentNote,
  type UsageLimitsInput,
  type UsageLimitsResult,
} from "./OrchestratorUsageLimits.ts";
import { PROVIDER_DISABLED } from "./agentAnswers.ts";
import { compactAge } from "./compactAge.ts";
import {
  addHeldMessage,
  heldBatches,
  combineHeldMessages,
  clipsHeldText,
  HELD_PARENT_MESSAGE_MAX_WAIT,
  hasSteerableTurn,
  type HeldParentMessage,
  shouldHoldForParent,
} from "./HeldParentMessages.ts";

/** Beside a router pick: the listing holds only what the pick needs. */
const ROUTER_PICK_ONLY_NOTE = "Pick and backup only. Omit task to list every provider.";
const decodeTaskGrade = Schema.decodeUnknownOption(
  Schema.Struct({
    taskId: NodeId,
    score: SubagentGrade.fields.score,
    note: Schema.optionalKey(Schema.String),
  }),
);

// How long startup waits for the settings that shape agent rules.
const SETTINGS_SNAPSHOT_WAIT = Duration.seconds(5);
const heldNotice = (text: string) =>
  (clipsHeldText(text) ? "Only the end fit. " : "") +
  "Tries within 2m or next turn if out of quota.";
const WORKFLOW_START = "workflow-start:";
const REUSED_SEND_KEY =
  "clientRequestId already sent another message, so this one was not sent. Use a new one.";
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1_000;
// Nothing is written while a task wait blocks, and Node fetch drops a silent call at 300 s.
const DEFAULT_TASK_WAIT_TIMEOUT_MS = 4 * 60 * 1_000;
// Antigravity's MCP client drops a silent tool call at 3m0s (`context deadline exceeded`).
const ANTIGRAVITY_MAX_WAIT_TIMEOUT_MS = 150 * 1_000;
const COUNCIL_DEFAULT_TIMEOUT_MS = 15 * 60 * 1_000;
const agentWaitLimitNotice = (timeoutMs: number) =>
  `Wait limit ${Math.round(timeoutMs / 1000)}s. Still running.`;
const delegateWaitLimitNotice = (timeoutMs: number) =>
  `${agentWaitLimitNotice(timeoutMs)} Completion wakes you.`;
const councilAgentWaitLimitNotice = (timeoutMs: number, pendingTaskIds: ReadonlyArray<string>) =>
  `Waited ${Math.round(timeoutMs / 1000)} s (this agent's limit); some council members are still running${pendingTaskIds.length > 0 ? ` (${pendingTaskIds.join(", ")})` : ""}. Wait on their taskIds with t3_thread_wait or wait for their completion wakes.`;

/** The brief every council member gets: the same question, answered blind. */
const councilBrief = (input: OrchestratorMcpCouncilInput) =>
  [
    "Answer independently for the lead. Read-only: no edits, installs, commits, deploys, subagents or user questions. Under 400 words: recommendation, key reasons, main risk or what would change your mind, confidence (low/medium/high).",
    "",
    "Question:",
    input.question,
    ...(input.context === undefined ? [] : ["", "Context:", input.context]),
  ].join("\n");
/**
 * What the lead reads of one member. Only a finished member has an answer: a failure or a stop
 * says why under `error`, so its words are never compared as a view.
 */
const councilAnswer = (
  result: DelegateTaskDetails,
): OrchestratorMcpCouncilResult["answers"][number] => {
  const written = result.summary?.trim() ? clipSummary(result.summary) : undefined;
  const member = {
    providerInstanceId: result.providerInstanceId,
    model: result.model ?? null,
    taskId: result.taskId,
    waitTimedOut: result.waitTimedOut ?? false,
  };
  if (result.status === "completed") {
    // A provider can end its turn without writing anything.
    if (written === undefined || result.summary === EMPTY_CHILD_RESULT_TEXT)
      return {
        ...member,
        status: "no_answer",
        answer: null,
        error:
          "This member's provider ended without writing an answer. Don't count it; retry with another model if you need a third view.",
      };
    return {
      ...member,
      status: result.status,
      answer: written.text,
      ...(written.nextOffset === undefined ? {} : { nextSummaryOffset: written.nextOffset }),
    };
  }
  const error =
    result.usageLimitPause === undefined
      ? written?.text
      : `${result.usageLimitPause.planName} is out of usage until ${result.usageLimitPause.resetAt}; it answers after that.`;
  return {
    ...member,
    status: result.status,
    answer: null,
    ...(result.hasPendingQuestion === true && result.pendingRequests !== undefined
      ? { pendingRequests: result.pendingRequests }
      : {}),
    ...(error === undefined ? {} : { error }),
  };
};
const MAX_WAIT_TIMEOUT_MS = 60 * 60 * 1_000;
// Events that can end a delegated task wait: the parent's task record,
// and the child's runs, nested tasks, provider background work, and questions.
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const DEFAULT_THREAD_LIST_LIMIT = 20;
// An omitted read is the page agents pay for. Callers can still request the
// previous 50 items, 10 runs, and 20_000 characters, up to the input caps.
const DEFAULT_THREAD_READ_LIMIT = 15;
// Search reads the whole thread newest first. Batches start small so short threads stay
// cheap and grow because each timeline page has a fixed cost. The first 1,000 items are
// always read; after that a call stops at the time budget and resumes from prevPosition.
const THREAD_SEARCH_FIRST_BATCH = 100;
const THREAD_SEARCH_MAX_BATCH = 2_000;
const THREAD_SEARCH_MIN_ITEMS = 1_000;
const THREAD_SEARCH_BUDGET_MS = 3_000;
const DEFAULT_THREAD_RUN_LIMIT = 1;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 4_000;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Thread JSON
// runs about 2 chars per token, so a read stops adding items here and reports the rest as more.
const THREAD_READ_BUDGET_CHARS = 30_000;
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly notice?: string;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

type BeforeDelegate = (
  workflow: boolean,
) => Effect.Effect<OrchestratorMcpDelegateTaskInput | undefined, OrchestratorMcpFailure>;

export interface OrchestratorMcpServiceShape {
  readonly keyCaller?: ReturnType<typeof makeChatKeyScope>["caller"];
  /** The requests for a saved key that a new one from the calling chat has to fit in with. */
  readonly connectRequests: (
    scope: McpInvocationScope,
    keyId: string,
  ) => Effect.Effect<ConnectRequests, OrchestratorMcpFailure>;
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly usageLimits: (
    scope: McpInvocationScope,
    input: typeof UsageLimitsInput.Type,
  ) => Effect.Effect<UsageLimitsResult, OrchestratorMcpFailure>;
  /**
   * What to tell a lead that names a model itself, without saying why, when Auto would pick
   * another. Undefined lets the call go ahead.
   */
  readonly autoObjection: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<string | undefined>;
  /** Lets the router learn how a lead's own choice, made for a reason it gave, turns out. */
  readonly noteOverruledAuto: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
    beforeStart?: BeforeDelegate,
  ) => Effect.Effect<DelegateTaskDetails, OrchestratorMcpFailure>;
  /** Asks several models one question independently, as parallel waited delegations. */
  readonly council: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCouncilInput,
  ) => Effect.Effect<OrchestratorMcpCouncilResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
    waitForChangeMs?: number,
    options?: { readonly acknowledge: boolean },
  ) => Effect.Effect<DelegateTaskDetails, OrchestratorMcpFailure>;
  /**
   * One page of the caller's direct children from records this computer already holds. It
   * never reads a provider or another computer, acknowledges results, or waits.
   */
  readonly taskTeamStatus: (
    scope: McpInvocationScope,
    cursor: number,
  ) => Effect.Effect<OrchestratorMcpTaskTeamResult, OrchestratorMcpFailure>;
  /** Saves grades for the caller's finished tasks; one that can't be saved is skipped, never failed. */
  readonly gradeTasks: (
    scope: McpInvocationScope,
    grades: OrchestratorMcpTaskGrades | undefined,
  ) => Effect.Effect<OrchestratorMcpGradesResult>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTaskRuns: (
    scope: McpInvocationScope,
    input: ScheduledTaskListRunsInput,
  ) => Effect.Effect<ScheduledTaskListRunsResult, OrchestratorMcpFailure>;
  readonly previewScheduledTaskWebhook: (
    scope: McpInvocationScope,
    input: ScheduledTaskPreviewWebhookInput,
  ) => Effect.Effect<ScheduledTaskPreviewWebhookResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /**
   * Asks the user for a secret through a card in the calling thread and waits
   * for the answer. The value never reaches the agent: the result is a status.
   */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly askUser: (
    scope: McpInvocationScope,
    input: OrchestratorMcpAskUserInput,
  ) => Effect.Effect<OrchestratorMcpAskUserResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly setThreadModel: ReturnType<typeof makeThreadModelUpdates>["update"];
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

/** The delegation has a receipt. Only the status lookup or wait failed. */
const acceptedTaskUnavailable = (id: NodeId) =>
  failure(
    "orchestration_error",
    `Accepted ${taskReference(id)}. Status unknown. Check task_status.`,
  );

export const delegateAsLead = (
  service: OrchestratorMcpServiceShape,
  scope: McpInvocationScope,
  { grades, ...input }: OrchestratorMcpDelegateTaskInput,
  routing: boolean,
) =>
  Effect.gen(function* () {
    // Only the workflow planner knows whether this is a drawn box or the lead's
    // own choice. A normal chat can do both, even in the same thread.
    let leadChoice = false;
    let feedback: OrchestratorMcpGradesResult | undefined;
    const beforeStart: BeforeDelegate = (workflow) =>
      Effect.gen(function* () {
        leadChoice = routing && !workflow;
        const objection = leadChoice ? yield* service.autoObjection(scope, input) : undefined;
        if (objection !== undefined) return yield* failure("invalid_request", objection);
        feedback = yield* service.gradeTasks(scope, grades);
        // The planner needs an omitted target to match an inherited model, even on a later turn.
        return workflow ? undefined : AutoModel.autoUnlessNamed(routing, input);
      });
    const started = yield* service.delegateTask(scope, input, beforeStart);
    if (leadChoice) yield* service.noteOverruledAuto(scope, input, started.taskId);
    return { started, feedback };
  });

function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return missingChat(error.threadId);
    case "ThreadManagementRunNotFoundError":
      return failure(
        "run_not_found",
        "No such run. Get runId with t3_thread_read and includeDetails:true.",
      );
    case "ThreadManagementWorktreeRestoreError":
    case "ThreadManagementThreadArchivedError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

/** Compare the choices as shown. The original picture files may no longer exist. */
function matchesQuestionCard(
  saved: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  questions: OrchestratorMcpAskUserInput["questions"],
  path: Path.Path | undefined,
) {
  const imageName = (file?: string) =>
    file === undefined ? undefined : (path?.basename(file) ?? file).trim().slice(0, 255) || "image";
  const visible = questions.filter(({ when }) => when === undefined);
  return (
    saved.length === visible.length &&
    saved.every((card, index) => {
      const question = visible[index]!;
      const options = question.options ?? [];
      return (
        card.question === question.question &&
        card.header === (question.header ?? "Question") &&
        card.image?.name === imageName(question.image) &&
        (card.multiSelect ?? false) === (question.multiSelect ?? false) &&
        (card.waitsForUser ?? false) === (question.important ?? false) &&
        card.options.length === options.length &&
        card.options.every((option, i) => {
          const choice = options[i]!;
          return (
            option.label === choice.label &&
            option.description === (choice.description ?? choice.label) &&
            option.image?.name === imageName(choice.image)
          );
        })
      );
    })
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Workspace strategy for a scheduled task created/updated over MCP: bound runs
 * post into the existing thread (the strategy is unused, keep root); unbound
 * runs launch a fresh worktree per run.
 */
function scheduledTaskWorkspaceStrategy(
  boundToThread: boolean,
): ScheduledTask["workspaceStrategy"] {
  return boundToThread
    ? { type: "root" }
    : { type: "worktree", baseRef: "main", startFromOrigin: true };
}

/** Check the saved launch, even if the folder or its edits have changed since dispatch. */
function matchesTaskWorkspace(
  input: OrchestratorMcpDelegateTaskInput,
  saved: OrchestrationV2WorkspacePreparation | undefined,
) {
  if (saved?.type !== "worktree")
    return (
      input.isolation !== "worktree" &&
      input.repositoryPath ===
        (saved?.type === "existing_worktree" ? saved.worktreePath : undefined)
    );
  return (
    input.isolation === "worktree" &&
    (input.withEdits === true) === (saved.parentSnapshot !== undefined) &&
    // The saved source can be a scratch checkout the parent has since left.
    (input.repositoryPath === undefined || input.repositoryPath === saved.sourcePath)
  );
}

/** Run times alone don't capture catch-up or webhook settings. */
function matchesTrigger(
  saved: ScheduledTask["schedule"],
  requested: OrchestratorMcpScheduleTaskInput["schedule"],
) {
  if (requested.type === "webhook") {
    return (
      saved.type === "webhook" &&
      (saved.maxDeliveryAgeMinutes ?? null) === (requested.maxDeliveryAgeMinutes ?? null) &&
      saved.signature?.header === requested.signature?.header.toLowerCase() &&
      saved.signature?.encoding === requested.signature?.encoding &&
      saved.signature?.prefix === requested.signature?.prefix
    );
  }
  return (
    isSameSchedule(saved, requested) &&
    (requested.type !== "fixed_time" ||
      (saved.type === "fixed_time" &&
        (saved.runMissed ?? false) === (requested.runMissed ?? false)))
  );
}

/** Webhook mechanics ride in the result, not in every turn's tool description. */
const WEBHOOK_SETUP_NOTE =
  "Webhook prompts receive untrusted request values through {{body.path}}, {{headers.name}}, {{query.name}}, {{body}} or {{request}} (method, redacted headers, body). For signatures, first collect the secret privately with request_secret, then set signature with its secretRef, header, encoding and optional prefix.";

/**
 * A webhook URL spends an authority to run a task. Even when the agent
 * may run the task, the bearer URL belongs only in the private owner view.
 */
function scheduledTaskSummary(
  task: ScheduledTask,
  mayRun: boolean,
  view: "saved" | "list" | "detail" = "saved",
): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    ...(view === "detail" ? { prompt: task.prompt } : {}),
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunHeldByBot ? SCHEDULED_TASK_HELD : task.lastRunStatus,

    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(view !== "list" && task.schedule.type === "webhook"
      ? {
          webhookSetup:
            WEBHOOK_SETUP_NOTE +
            (mayRun && task.webhook?.url
              ? " The private webhook URL is ready. The owner can copy it from the task on a direct connection."
              : ""),
        }
      : {}),
  };
}

/** A one-time task that was over a day ago. They pile up, and an agent rarely needs them. */
const isLongFinished = (task: ScheduledTask, now: DateTime.DateTime) =>
  task.schedule.type === "once" &&
  task.nextRunAt === null &&
  task.lastRunStatus !== "running" &&
  DateTime.isLessThan(
    DateTime.makeUnsafe(task.lastRunAt ?? task.schedule.runAt),
    DateTime.subtract(now, { days: 1 }),
  );

const RECENT_FAILURE_NOTE_MESSAGE_LENGTH = 160;

/** A short line for agents choosing a provider: a usage limit or a failing provider. */
function recentFailureNote(
  provider: ServerProvider,
  now: number,
  model?: string,
): { readonly recentFailure?: string } {
  // An account failure outlives its retry time until a run works: a lead should
  // know the last run here ended signed out, even when another try is allowed.
  const failure =
    activeProviderFailure(provider, now, model) ?? rememberedAccountFailure(provider, model);
  if (!failure) return {};
  const message =
    failure.message.length <= RECENT_FAILURE_NOTE_MESSAGE_LENGTH
      ? failure.message
      : `${failure.message.slice(0, RECENT_FAILURE_NOTE_MESSAGE_LENGTH - 1)}…`;
  const what =
    failure.kind === "usage_limit"
      ? `usage limit${failure.resetAt ? ` until ${failure.resetAt}` : ""}`
      : `provider error at ${failure.occurredAt}`;
  return { recentFailure: `${what}: ${message}` };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a few current ones. */
function advertisedModelsHint(models: ServerProvider["models"], requested: string): string {
  const limit = 5;
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return ` Did you mean ${close
      .slice(0, limit)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const current = models.filter((model) => model.isLegacy !== true);
  if (current.length === 0) return "";
  const omitted = current.length - Math.min(current.length, limit);
  return ` Advertised: ${current
    .slice(0, limit)
    .map((model) => model.slug)
    .join(", ")}${omitted > 0 ? ` and ${omitted} more` : ""}.`;
}

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

export function delegatedTaskRun(
  childProjection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "contextTransfers"
  >,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return answeringRun(childProjection, taskRun);
  const messageId = threadSendMessageId(task.id);
  if (messageId !== undefined)
    return childProjection.runs.find((run) => run.userMessageId === messageId);
  if (
    childProjection.thread.forkedFrom?.type === "node" &&
    childProjection.thread.forkedFrom.nodeId !== task.id
  ) {
    return followupRunsByMessage(childProjection, task)[0];
  }
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    // Legacy delegated-task projections predate the durable spawn transfer.
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

export function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  // Held queued runs wait for the user to resume the child; task_cancel holds them.
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

const TASK_TEAM_PAGE = 12;
/** The first page grows to every open child: the next page costs the lead a whole extra step. */
const TASK_TEAM_OPEN_PAGE = 60;
/** Reads in flight at once for one team page: live children's questions, then page rows. */
const TASK_TEAM_READS = 4;

const teamFirstPage = (open: number) =>
  Math.max(TASK_TEAM_PAGE, Math.min(open, TASK_TEAM_OPEN_PAGE));

/**
 * A team page row's state from the child's record alone. A later turn's activity outranks the
 * original task's settled status, as the ownership read in ProjectionStore does.
 */
function teamTaskState(task: OrchestrationV2Subagent, now: number) {
  const activity = task.childActivity;
  const recorded = activity?.status ?? task.status;
  const status: OrchestratorMcpTaskTeamEntry["status"] =
    task.usageLimitPause !== undefined
      ? "paused"
      : recorded === "pending"
        ? "queued"
        : recorded === "idle"
          ? "unknown"
          : recorded;
  const terminal = status !== "unknown" && isTerminalTaskStatus(status);
  const since =
    activity !== undefined
      ? ((terminal ? activity.completedAt : null) ?? activity.startedAt)
      : DateTime.toEpochMillis((terminal ? task.completedAt : task.startedAt) ?? task.updatedAt);
  return {
    status,
    terminal,
    age: compactAge(now - since),
    hasResult: task.result !== null || (activity?.result ?? null) !== null,
  };
}

function isLocalSubagentOf(
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "lineage">,
  parentId: ThreadId,
) {
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentEnvironmentId === undefined &&
    thread.lineage.parentThreadId === parentId
  );
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (!isLocalSubagentOf(target.thread, parent.thread.id)) return [];
  return parent.subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.remote === undefined &&
      task.threadId === parent.thread.id &&
      task.childThreadId === target.thread.id &&
      delegatedTaskRuns(target, task).some((run) => returnedRunIds.has(run.id)),
  );
}

function taskResultTransfer(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers">,
  child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const taskRuns = delegatedTaskRuns(child, task);
  const runIds = new Set(taskRuns.map((run) => run.id));
  if (originalRun !== undefined) runIds.add(originalRun.id);
  const original =
    child.thread.forkedFrom?.type !== "node" || child.thread.forkedFrom.nodeId === task.id;
  const transfers = parent.contextTransfers.filter(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parent.thread.id &&
      ((transfer.sourcePoint.runId !== undefined && runIds.has(transfer.sourcePoint.runId)) ||
        (original &&
          transfer.sourcePoint.runId === undefined &&
          originalRun?.delegatedTaskId === undefined)),
  );
  if (original) return transfers[0];
  for (const run of taskRuns.toSorted((a, b) =>
    runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0,
  )) {
    const transfer = transfers.find((candidate) => candidate.sourcePoint.runId === run.id);
    if (transfer !== undefined) return transfer;
  }
  return undefined;
}

function pageIncludesTerminalTaskResult(input: {
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers">;
  readonly page: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems"
  >;
  readonly maxChars: number;
}): boolean {
  const transfer = taskResultTransfer(input.parent, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = delegatedTaskResult(input.target, run, {
    runs: delegatedTaskRuns(input.target, input.task),
    messages: input.target.messages,
  });

  const withPlan = (text: string, plan: typeof result.attachedPlan) => {
    // The read limit applies to the reply and the attached plan separately.
    if (text.length > input.maxChars) return null;
    if (!plan) return text;
    if (
      plan.markdown.length > input.maxChars ||
      !input.page.some(
        (row) =>
          row.sourceThreadId === input.target.thread.id &&
          row.sourceItemId === plan.itemId &&
          row.item.type === "proposed_plan" &&
          row.item.markdown === plan.markdown,
      )
    )
      return null;
    return `${text}\n\n${plan.markdown}`;
  };
  const report = result.priorReport;
  if (
    report !== undefined &&
    (report.text.length > input.maxChars ||
      !input.page.some(
        (row) =>
          row.sourceThreadId === input.target.thread.id &&
          row.sourceItemId === report.itemId &&
          row.item.type === "assistant_message" &&
          row.item.text === report.text,
      ))
  )
    return false;
  // The report a short wake reply came after is part of the result the lead must see.
  const earlier = result.earlierReply;
  if (
    earlier !== undefined &&
    !input.page.some(
      (row) =>
        row.sourceThreadId === input.target.thread.id &&
        (row.item.type === "assistant_message" || row.item.type === "proposed_plan") &&
        ((earlier.itemId !== null && row.sourceItemId === earlier.itemId) ||
          (earlier.messageId !== null &&
            row.item.type === "assistant_message" &&
            row.item.messageId === earlier.messageId)) &&
        withPlan(
          row.item.type === "assistant_message" ? row.item.text : row.item.markdown,
          earlier.attachedPlan,
        ) === earlier.text,
    )
  )
    return false;
  // A silent wake publishes the earlier report alone. There is no second item to read.
  if (result.messageId === null && result.turnItemId === null)
    return earlier !== undefined && earlier.text === input.task.result;
  return input.page.some((row) => {
    if (row.sourceThreadId !== input.target.thread.id) return false;
    const matchesResult =
      (result.turnItemId !== null && row.sourceItemId === result.turnItemId) ||
      (result.messageId !== null &&
        row.item.type === "assistant_message" &&
        row.item.messageId === result.messageId);
    if (!matchesResult) return false;

    const text = turnItemText(row.item);
    if (text === null || text.length > input.maxChars) return false;
    // The page can capture a draft just before the same item receives its final text.
    if (row.item.type !== "assistant_message" && row.item.type !== "proposed_plan") return true;
    const shown = withPlan(text, result.attachedPlan);
    return (
      shown !== null &&
      result.text ===
        (earlier === undefined ? shown : `${shown}${EARLIER_REPLY_SEPARATOR}${earlier.text}`)
    );
  });
}

function eligibleTerminalResultRuns(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const monitorMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome === "updated",
      )
      .map((message) => message.id),
  );
  const finalMonitorRuns = new Set(
    projection.messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome !== "updated",
      )
      .map((message) => message.runId),
  );
  // A run a restart cut or a retry repeats, and each such run before it in the chain, has no
  // outcome while a continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const continuedRunId = (run: OrchestrationV2Run | undefined) =>
    run?.restartContinuationOfRunId ?? run?.providerRetryContinuationOfRunId;
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = continuedRunId(runsById.get(id));
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (run.automaticProviderRetry?.status === "scheduled") supersede(run.id);
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(continuedRunId(run));
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        (!monitorMessageIds.has(run.userMessageId) || finalMonitorRuns.has(run.id)) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        // A cancelled queue entry may finish before the task ahead of it. A task that
        // never started has no later reply, even if the child keeps working.
        (run.id === delegatedRun?.id ||
          (delegatedRun !== undefined &&
            delegatedRun.startedAt !== null &&
            run.startedAt !== null &&
            run.ordinal > delegatedRun.ordinal &&
            runRanAfter(run, delegatedRun))),
    )
    .toSorted((left, right) => (runRanAfter(left, right) ? -1 : runRanAfter(right, left) ? 1 : 0));
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

const DELEGATED_TASK_PREFIX = "node:delegated-task:";

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      encodeRequestPart(input.scope.requestNamespace),
      encodeRequestPart(input.operation),
      encodeRequestPart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      encodeRequestPart(input.scope.requestNamespace),
      encodeRequestPart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      encodeRequestPart(input.scope.requestNamespace),
      encodeRequestPart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      encodeRequestPart(input.scope.requestNamespace),
      encodeRequestPart(input.operation),
      encodeRequestPart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail = input.title?.trim() || input.prompt?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  return detail.length > 80 ? `${detail.slice(0, 77)}...` : detail;
}

/**
 * The role a lead picked, as data for the task record. The brief itself is sent as written: a
 * child already knows it is a subagent, and an added role sentence could contradict the brief.
 */
export function taskRole(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role">,
): OrchestrationV2SubagentRole | undefined {
  return input.role === undefined || input.role === "general" ? undefined : input.role;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): { readonly settled: boolean; readonly settledAt: string | null } {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): { readonly snoozed: boolean; readonly snoozedUntil: string | null } {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

const DELEGATED_TASK_ITEM_PREFIX = "turn-item:delegated-task:";

/** The id task_status and task_cancel take. A shell names a delegated task by its chat item. */
const agentTaskId = (taskId: string) =>
  taskId.startsWith(DELEGATED_TASK_ITEM_PREFIX)
    ? taskReference(`node:${taskId.slice("turn-item:".length)}`)
    : taskId;

// Shells already use the shared pending-work derivation, including its settlement gate.
function threadBackgroundWork(
  shell: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
) {
  const tasks = (shell.pendingBackgroundTasks ?? []).map((task) => ({
    taskId: agentTaskId(task.taskId),
    kind: task.kind,
    ...(task.description === undefined ? {} : { description: task.description }),
    ...(task.kind === "subagent" && task.usageLimitPause !== undefined
      ? { status: "paused" as const, usageLimitPause: task.usageLimitPause }
      : {}),
    ...(task.kind === "subagent" && task.childThreadId !== undefined
      ? { childThreadId: task.childThreadId }
      : {}),
  }));
  return {
    ...(shell.blockedOnThreadWait === true ? { blockedOnThreadWait: true as const } : {}),
    ...(tasks.length === 0 ? {} : { pendingBackgroundTasks: tasks }),
  };
}

// The last prompt can be complete while a monitor or native child still owes a result.
function threadStatus(
  active: OrchestratorMcpThreadListItem["status"] | null | undefined,
  latest: OrchestratorMcpThreadListItem["status"],
  shell: OrchestrationV2ThreadShell,
) {
  if (active != null) return active;
  if (latest === "failed") return latest;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ? "waiting" : latest;
}

function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(
    shell.activityRunStatus ?? (shell.activeRunId ? shell.status : null),
    shell.status,
    shell,
  );
}

function listItemFromShell(
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  includeDetails: boolean,
): OrchestratorMcpThreadListItem {
  const { settled, settledAt } = threadSettlement(shell);
  const { snoozed, snoozedUntil } = threadSnooze(shell, nowMs);
  // Rows leave out fields with no value.
  return {
    ...threadBackgroundWork(shell),
    threadId: shell.id,
    title: shell.title,
    createdBy: shell.createdBy,
    status: listedThreadStatus(shell),
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    ...(includeDetails
      ? {
          creationSource: shell.creationSource === "workflows" ? "server" : shell.creationSource,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          itemCount: shell.visibleItemCount,
          createdAt: DateTime.formatIso(shell.createdAt),
        }
      : {}),
    ...(shell.linkedPullRequest ? { linkedPullRequest: shell.linkedPullRequest } : {}),
    settled,
    ...(settledAt === null ? {} : { settledAt }),
    snoozed,
    ...(snoozedUntil === null ? {} : { snoozedUntil }),
    ...(shell.pinnedAt == null ? {} : { pinned: true }),
    ...(shell.lineage.parentThreadId === null
      ? {}
      : { parentThreadId: shell.lineage.parentThreadId }),
    ...(shell.lineage.relationshipToParent === null
      ? {}
      : { relationshipToParent: shell.lineage.relationshipToParent }),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function threadListPage(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  input: OrchestratorMcpThreadListInput,
  nowMs: number,
  includeDetails: boolean,
) {
  const statuses = input.statuses === undefined ? null : new Set(input.statuses);
  const titleContains = input.titleContains?.toLocaleLowerCase();
  const filtered = threads.filter(
    (thread) =>
      (statuses === null || statuses.has(listedThreadStatus(thread))) &&
      (input.settled === undefined || threadSettlement(thread).settled === input.settled) &&
      (input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed) &&
      (titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains)),
  );
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
  const page = filtered.slice(cursor, cursor + limit);
  return {
    threads: page.map((shell) => listItemFromShell(shell, nowMs, includeDetails)),
    nextCursor: cursor + page.length < filtered.length ? cursor + page.length : null,
    total: filtered.length,
  };
}

function threadDetail(
  projection: ProjectionRecords<"runs" | "runtimeRequests">,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  const { settled, settledAt } = threadSettlement(projection.thread);
  // From the shell, like the list, so read and list agree on snooze state.
  const { snoozed, snoozedUntil } = threadSnooze(shell, nowMs);
  const regeneration = projection.thread.titleRegeneration;
  // Like list rows, fields with no value are left out.
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    createdBy: projection.thread.createdBy,
    creationSource:
      projection.thread.creationSource === "workflows"
        ? "server"
        : projection.thread.creationSource,
    status: threadStatus(active?.status, latest?.status ?? "idle", shell),
    ...(latest === undefined ? {} : { latestRunId: latest.id }),
    ...(shell.lastErrorClass == null ? {} : { lastErrorClass: shell.lastErrorClass }),
    ...(shell.usageLimitResetAt == null ? {} : { usageLimitResetAt: shell.usageLimitResetAt }),
    ...(active === undefined ? {} : { activeRunId: active.id }),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    ...(projection.thread.linkedPullRequest == null
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(regeneration == null
      ? {}
      : {
          titleRegeneration: {
            requestId: regeneration.requestId,
            startedAt: DateTime.formatIso(regeneration.startedAt),
          },
        }),
    ...(projection.thread.branch === null ? {} : { branch: projection.thread.branch }),
    ...(projection.thread.worktreePath === null
      ? {}
      : { worktreePath: projection.thread.worktreePath }),
    ...(projection.thread.lineage.parentThreadId === null
      ? {}
      : { parentThreadId: projection.thread.lineage.parentThreadId }),
    ...(projection.thread.lineage.relationshipToParent === null
      ? {}
      : { relationshipToParent: projection.thread.lineage.relationshipToParent }),
    runCount: projection.totalRunCount ?? projection.runs.length,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    archived: projection.thread.archivedAt !== null,
    settled,
    ...(settledAt === null ? {} : { settledAt }),
    snoozed,
    ...(snoozedUntil === null ? {} : { snoozedUntil }),
    ...(shell.pinnedAt == null ? {} : { pinned: true }),
    ...threadBackgroundWork(shell),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function threadRun(run: OrchestrationV2Run): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    requestedAt: DateTime.formatIso(run.requestedAt),
    ...(run.startedAt === null ? {} : { startedAt: DateTime.formatIso(run.startedAt) }),
    ...(run.completedAt === null ? {} : { completedAt: DateTime.formatIso(run.completedAt) }),
  };
}

function jsonText(value: unknown): string {
  try {
    // Item text counts against maxCharsPerItem, so indentation would spend the cap on whitespace.
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** A tool's answer as text: what it wrote as it stands, and data as JSON. */
function toolOutputText(output: unknown): string {
  const answer = singleToolOutput(output);
  if (typeof answer === "string") return answer;
  const failed = Predicate.isObject(answer) && answer.isError === true;
  const other = Predicate.isObject(answer)
    ? Object.keys(answer).filter((key) => key !== "content" && key !== "isError")
    : [];
  const blocks: unknown =
    Predicate.isObject(answer) && other.length === 0 ? answer.content : answer;
  if (!Array.isArray(blocks) || blocks.length === 0) return jsonText(answer);
  const texts = blocks.map((block: unknown) =>
    Predicate.isObject(block) && block.type === "text" && typeof block.text === "string"
      ? block.text
      : jsonText(block),
  );
  return `${failed ? "Failed: " : ""}${texts.join("\n")}`;
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return (
        // A moved chat's history holds the prompt, so a shortened one can be read back here.
        item.promptText ??
        [item.summary, item.detail].filter((part) => part !== undefined).join("\n")
      );
    case "user_message":
      // The text the provider received, context records expanded: a handoff that
      // shortened this item promises the rest can be read back here by its id, and
      // the cut part can be exactly what only the expansion contains.
      return projectComposerContextForProvider({
        text: item.text,
        records: item.context?.records ?? [],
      });
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request":
      return jsonText(item.questions);
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return item.prompt ?? item.requestKind;
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "subagent":
      // Result first, so a capped read still opens with it. The task follows: a
      // handoff carries both and names the item when it cuts either.
      return [item.result ?? item.progress ?? "No result yet.", `Task: ${item.prompt}`].join(
        "\n\n",
      );
    case "dynamic_tool":
      // Not as one JSON value: that would escape every quote and line a tool wrote.
      return [
        `${item.toolName ?? "Tool"} ${jsonText(item.input)}`,
        ...(item.output == null ? [] : [toolOutputText(item.output)]),
      ].join("\n");
  }
}

/** Offsets count UTF-16 units, but each slice travels separately as UTF-8. */
function characterBoundary(text: string, offset: number) {
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  /** The thread being read; its own items omit sourceThreadId. */
  readonly threadId: ThreadId;
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly snippet?: string;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const text = input.snippet === undefined ? turnItemText(input.row.item) : null;
  const offset = characterBoundary(text ?? "", input.textOffset ?? 0);
  const cut = characterBoundary(text ?? "", offset + input.maxChars);
  // A one-unit page still has to deliver the first character and advance.
  const end = cut === offset ? offset + 2 : cut;
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  // Fields with no value are left out: a page repeats them per item.
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    ...(input.row.sourceThreadId === input.threadId
      ? {}
      : { sourceThreadId: input.row.sourceThreadId }),
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    ...(input.row.item.runId === null ? {} : { runId: input.row.item.runId }),
    ...(messageId === null ? {} : { messageId }),
    ...(message === undefined ? {} : { createdBy: message.createdBy }),
    ...(message === undefined
      ? {}
      : {
          creationSource:
            message.creationSource === "workflows" ? ("server" as const) : message.creationSource,
        }),
    type:
      input.row.item.type === "user_message" &&
      messageId !== null &&
      isTeamBoardNoteMessageId(messageId)
        ? "notification"
        : input.row.item.type,
    status: input.row.item.status,
    ...(input.row.item.title === null ? {} : { title: input.row.item.title }),
    ...(text === null ? {} : { text: text.slice(offset, end) }),
    ...(input.snippet === undefined ? {} : { snippet: input.snippet }),
    ...(textTruncated ? { textTruncated: true as const, nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const ThreadCompletionWatch = Schema.Struct({
  callerThreadId: ThreadId,
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
});
type ThreadCompletionWatch = typeof ThreadCompletionWatch.Type;
const ThreadCompletionWatches = Schema.fromJsonString(Schema.Array(ThreadCompletionWatch));
const decodeCompletionWatches = Schema.decodeUnknownEffect(ThreadCompletionWatches);
const encodeCompletionWatches = Schema.encodeEffect(ThreadCompletionWatches);
const completionWatchKey = (watch: ThreadCompletionWatch) =>
  [watch.callerThreadId, watch.threadId, watch.runId].map(encodeRequestPart).join(":");

const makeCompletionWatchStore = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fileServices = Context.make(FileSystem.FileSystem, fs).pipe(Context.add(Path.Path, path));
  const filePath = path.join(stateDir, "thread-completion-watches.json");
  const lock = yield* Semaphore.make(1);
  // A damaged file would refuse every new watch, too.
  const load = loadStateFile({
    filePath,
    decode: decodeCompletionWatches,
    empty: [] as ReadonlyArray<ThreadCompletionWatch>,
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const update = (
    f: (watches: ReadonlyArray<ThreadCompletionWatch>) => ReadonlyArray<ThreadCompletionWatch>,
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        const before = yield* load;
        const after = f(before);
        if (after === before) return;
        const contents = yield* encodeCompletionWatches(after);
        yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.provide(fileServices));
      }),
    );
  return { load: lock.withPermit(load), update };
});

class ThreadCompletionWatchStore extends Context.Service<
  ThreadCompletionWatchStore,
  Effect.Success<typeof makeCompletionWatchStore>
>()("t3/mcp/OrchestratorMcpService/ThreadCompletionWatchStore") {}

export const layerThreadCompletionWatchStore = Layer.effect(
  ThreadCompletionWatchStore,
  makeCompletionWatchStore,
);

/** How long a subagent that hit a usage limit right away keeps its plan from being tried again. */
const RECENT_QUOTA_FAILURE = Duration.minutes(2);

const make = Effect.gen(function* () {
  const layerScope = yield* Effect.scope;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const workflows = yield* Effect.serviceOption(WorkflowsService.WorkflowsService);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const canonicalWorkspacePath = (candidate: string) => {
    const resolved = Option.isSome(pathService) ? pathService.value.resolve(candidate) : candidate;
    return (
      Option.isSome(fileSystem)
        ? fileSystem.value.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved))
        : Effect.succeed(resolved)
    ).pipe(Effect.map(normalizeProjectPathForComparison));
  };
  const monitors = yield* Effect.serviceOption(MonitorService.MonitorService);
  const rankings = yield* Effect.serviceOption(SubagentRankings);
  const modelRouting = yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook);
  const accountLoad = yield* Effect.serviceOption(AccountLoadService.AccountLoadService);
  const crypto = yield* Crypto.Crypto;
  const mcpSessions = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  // What a delegation with its own worktree reads from Git. A lead that starts many subagents
  // in one step asks the same thing for each of them, so those calls share one read.
  const { readCheckout, readBranch, hasCommit } = yield* makeCheckoutReads(gitDriver);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const localFiles = yield* LocalFiles.LocalFileAttachments;
  const createThreadLock = yield* KeyedLock.make<CommandId>();
  const questionLock = yield* KeyedLock.make<string>();
  const sendCommandLock = yield* KeyedLock.make<CommandId>();

  // Settings' grading switch: off drops the rule from agent instructions and
  // ignores grades from clients that still have the field cached.
  // Read in the background: until it lands, or if settings fail, grading stays on.
  let gradingOn = true;
  registerGradingEnabled(() => gradingOn);
  // Settings > Agents levels; every level stays "default" until settings are read.
  let agentBehavior = DEFAULT_AGENT_BEHAVIOR;
  registerAgentBehavior(() => agentBehavior);
  const rulesOut = (model: string, instanceId: string) =>
    Option.isSome(modelRouting) && modelRouting.value.rulesOut?.(model, instanceId) === true;
  const supersededFor = (providers: ReadonlyArray<ServerProvider>) =>
    AutoModel.retiredForAgents(Option.getOrUndefined(modelRouting), providers);
  // Only a running router answers `task`, so only then are agents told to pass it.
  registerRouterActive(() => Option.isSome(modelRouting) && modelRouting.value.enabled);
  // Null until settings are read: the general rankings rule stays until then.
  let rankedKinds: ReadonlyArray<string> | null = null;
  registerRankedTaskKinds(() => rankedKinds);
  const firstSettings = yield* Deferred.make<void>();
  yield* Effect.gen(function* () {
    // Subscribe before the snapshot so a change in between is not lost.
    const changes = yield* serverSettings.subscribeChanges;
    // The secret-free read: an unreadable secret must not put the rules on defaults.
    const initial = Stream.fromEffect(serverSettings.getProviderPolicy).pipe(
      Stream.catchCause((cause) =>
        Stream.fromEffect(
          Effect.logWarning("agent rules could not read settings; using defaults", {
            cause: Cause.squash(cause),
          }).pipe(Effect.andThen(Deferred.succeed(firstSettings, undefined))),
        ).pipe(Stream.drain),
      ),
    );
    yield* Stream.concat(initial, changes).pipe(
      Stream.runForEach((settings) =>
        Effect.sync(() => {
          gradingOn = settings.subagentGrading;
          agentBehavior = agentBehaviorLevels(settings.agentBehavior);
          rankedKinds = rankedModelRankingKinds(settings.modelRankings);
        }).pipe(Effect.andThen(Deferred.succeed(firstSettings, undefined))),
      ),
    );
  }).pipe(
    Effect.catchCause(() => Effect.void),
    Effect.ensuring(Deferred.succeed(firstSettings, undefined)),
    Effect.forkIn(layerScope),
  );
  const settingsRead = yield* Deferred.await(firstSettings).pipe(
    Effect.timeoutOption(SETTINGS_SNAPSHOT_WAIT),
  );
  if (Option.isNone(settingsRead)) {
    yield* Effect.logWarning(
      "agent rules: settings not read in time; using defaults until they are",
    );
  }

  // The outbox owns accepted notes. These queues also include the batch awaiting
  // confirmation, so a retry during a slow dispatch sees its original receipt.
  const outbox = Option.getOrUndefined(yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2));
  const threadLocks = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadCommandExecutor.ThreadCommandExecutor),
  );
  const heldId = (id: MessageId) => `effect:held-update:${id}`;
  type WaitingNote = HeldParentMessage & { readonly due: number };
  const heldByParent = new Map<ThreadId, ReadonlyArray<WaitingNote>>();
  const watchedParents = new Set<ThreadId>();
  // Accepted held-message receipts keyed by requestNamespace (bounded LRU) so retries
  // carrying a fresh value-equal scope still deduplicate without unbounded growth.
  const MAX_ACCEPTED_HELD_NAMESPACES = 256;
  const MAX_ACCEPTED_HELD_PER_NAMESPACE = 128;
  type AcceptedNote = {
    readonly targetId: ThreadId;
    readonly textDigest?: string;
    readonly direct?: Pick<OrchestratorMcpThreadSendResult, "delivery" | "runId" | "taskId">;
  };
  const acceptedHeldByNamespace = new Map<string, Map<MessageId, AcceptedNote>>();
  // One-message-per-owner-attachment grants for linked chats, keyed by
  // callerThreadId + runId + ownerMessageId + target, bounded LRU.
  const MAX_USED_ATTACHED_GRANTS = 1024;
  const usedAttachedGrants = new Map<
    string,
    { readonly messageId: MessageId; readonly state: "in-flight" | "sent" }
  >();
  const attachedGrantKey = (
    callerThreadId: ThreadId,
    runId: RunId,
    grantMessageId: MessageId,
    target: { readonly environmentId: string; readonly threadId: ThreadId },
  ): string =>
    `${callerThreadId}\0${runId}\0${grantMessageId}\0${target.environmentId}\0${target.threadId}`;
  const setAttachedGrantState = (
    key: string,
    entry: { readonly messageId: MessageId; readonly state: "in-flight" | "sent" },
  ): void => {
    if (usedAttachedGrants.has(key)) {
      usedAttachedGrants.delete(key);
    } else if (usedAttachedGrants.size >= MAX_USED_ATTACHED_GRANTS) {
      const oldest = usedAttachedGrants.keys().next();
      if (!oldest.done) usedAttachedGrants.delete(oldest.value);
    }
    usedAttachedGrants.set(key, entry);
  };
  const noteDigest = (message: string) =>
    crypto
      .digest("SHA-256", new TextEncoder().encode(encodeJsonText(message)))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  // After a restart a delivered update has no in-memory receipt. Replay its
  // original command instead of sending it again under a new batch ID.
  const alreadyDispatched = (threadId: ThreadId, commandId: CommandId) =>
    threadManagement
      .withIntakeReceipt({ threadId, commandId, type: "message.dispatch" }, (accepted) =>
        Effect.succeed(accepted),
      )
      .pipe(
        Effect.mapError((error) =>
          typeof error.cause === "string" && error.cause.includes("belongs to another thread")
            ? failure("invalid_request", REUSED_SEND_KEY)
            : threadManagementFailure(error),
        ),
      );
  const findPendingHeld = (messageId: MessageId): HeldParentMessage | undefined => {
    for (const messages of heldByParent.values()) {
      const match = messages.find((message) => message.messageId === messageId);
      if (match !== undefined) return match;
    }
    return undefined;
  };
  const checkHeldRetry = Effect.fnUntraced(function* (
    messageId: MessageId,
    { namespace, targetId, textDigest }: NonNullable<HeldParentMessage["receipt"]>,
    held: OrchestratorMcpThreadSendResult,
    text: string,
  ) {
    const pending = findPendingHeld(messageId);
    let accepted = acceptedHeldByNamespace.get(namespace)?.get(messageId);
    if (!pending && !accepted && outbox) {
      const saved = yield* outbox
        .get(heldId(messageId))
        .pipe(Effect.mapError(threadManagementFailure));
      if (Option.isSome(saved) && saved.value.request.type === "subagent-update.held") {
        if (saved.value.status === "cancelled")
          return yield* failure("thread_not_sendable", "The held note could not be delivered.");
        if (saved.value.status === "succeeded") accepted = saved.value.request.message.receipt;
      }
    }
    if (accepted !== undefined && accepted.targetId !== targetId)
      return yield* failure("invalid_request", REUSED_SEND_KEY);
    if (pending?.receipt !== undefined && pending.receipt.targetId !== targetId)
      return yield* failure("invalid_request", REUSED_SEND_KEY);
    const previous = accepted ?? pending?.receipt;
    if (previous?.textDigest !== undefined && previous.textDigest !== textDigest)
      return yield* failure("invalid_request", REUSED_SEND_KEY);
    if (accepted === undefined) return pending ? held : undefined;
    // Replay the delivery receipt, never an old run status or another two-minute promise.
    return (
      accepted.direct
        ? {
            threadId: targetId,
            messageId,
            ...accepted.direct,
            status: null,
            notice: "Already sent.",
          }
        : {
            ...held,
            notice:
              "Already sent from held updates." + (clipsHeldText(text) ? " Only the end fit." : ""),
          }
    ) satisfies OrchestratorMcpThreadSendResult;
  });
  const recordAcceptedHeldReceipt = (
    namespace: string,
    messageId: MessageId,
    note: AcceptedNote,
  ): void => {
    let receipts = acceptedHeldByNamespace.get(namespace);
    if (receipts !== undefined) {
      acceptedHeldByNamespace.delete(namespace);
    } else {
      if (acceptedHeldByNamespace.size >= MAX_ACCEPTED_HELD_NAMESPACES) {
        const oldest = acceptedHeldByNamespace.keys().next();
        if (!oldest.done) acceptedHeldByNamespace.delete(oldest.value);
      }
      receipts = new Map<MessageId, AcceptedNote>();
    }
    acceptedHeldByNamespace.set(namespace, receipts);
    if (receipts.has(messageId)) receipts.delete(messageId);
    else if (receipts.size >= MAX_ACCEPTED_HELD_PER_NAMESPACE) {
      const oldest = receipts.keys().next();
      if (!oldest.done) receipts.delete(oldest.value);
    }
    receipts.set(messageId, note);
  };
  const activeCallerRunId = (scope: McpInvocationScope): Effect.Effect<RunId | undefined> =>
    scope.thread === undefined ||
    Option.isNone(mcpSessions) ||
    mcpSessions.value.activeRunForProviderSession === undefined
      ? Effect.succeed(undefined)
      : mcpSessions.value.activeRunForProviderSession(scope.thread.providerSessionId);
  const overviewReadCounts = new WeakMap<
    NonNullable<McpInvocationScope["thread"]>,
    { runId: RunId; count: number }
  >();

  const heldRetry = Schedule.min([Schedule.exponential("5 seconds"), Schedule.spaced("5 minutes")]);
  const isPermanentHeldParentError = (error: { readonly _tag: string }) =>
    error._tag === "ThreadManagementThreadNotFoundError" ||
    error._tag === "OrchestratorThreadAboveModeLimitError";

  /** A crash is tried again too: it would end the watcher, and with it every later note. */
  const crashAsError = Effect.catchDefect((cause: unknown) =>
    Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "deliver-held", cause })),
  );

  /** The chat that leads a note's sender by now, where another one took that subagent over. */
  const newLeadOf = (parentThreadId: ThreadId, note: HeldParentMessage) =>
    Effect.gen(function* () {
      const sender = yield* threadManagement.getThreadShell(note.senderThreadId);
      if (sender === null || sender.lineage.parentEnvironmentId !== undefined) return null;
      const leadId = sender.lineage.parentThreadId;
      if (leadId == null || leadId === parentThreadId) return null;
      const lead = yield* threadManagement.getThreadShell(leadId);
      return lead === null || lead.deletedAt !== null
        ? null
        : { threadId: lead.id, projectId: lead.projectId };
    });

  /** Hands over the notes of subagents that another chat leads by now. */
  const passOnHeld = (parentThreadId: ThreadId) =>
    Effect.gen(function* () {
      const leads = new Map<ThreadId, { threadId: ThreadId; projectId: ProjectId } | null>();
      for (const message of heldByParent.get(parentThreadId) ?? []) {
        const sender = message.senderThreadId;
        if (!leads.has(sender)) leads.set(sender, yield* newLeadOf(parentThreadId, message));
        const lead = leads.get(sender);
        if (lead == null) continue;
        // Saved for the new lead, it must also wait there: the next turn can interrupt this.
        yield* Effect.gen(function* () {
          if (outbox)
            yield* outbox.groupHeldUpdates(
              [heldId(message.messageId)],
              lead.threadId,
              message.commandId,
              lead.projectId,
            );
          const rest = (heldByParent.get(parentThreadId) ?? []).filter(
            (candidate) => candidate !== message,
          );
          if (rest.length === 0) heldByParent.delete(parentThreadId);
          else heldByParent.set(parentThreadId, rest);
          yield* watchNote(lead.threadId, { ...message, projectId: lead.projectId });
        }).pipe(Effect.uninterruptible);
      }
    });

  /** What changes who gets the held notes: a takeover, or the end of the lead. */
  const changesLead = ({ event }: OrchestrationV2StoredEvent) =>
    event.type === "thread.deleted" ||
    (event.type === "turn-item.updated" &&
      event.payload.type === "system_notice" &&
      event.payload.movedSubagents !== undefined);

  const deliverHeld = (parentThreadId: ThreadId) =>
    Effect.gen(function* () {
      yield* passOnHeld(parentThreadId);
      const held = heldByParent.get(parentThreadId) ?? [];
      for (const messages of heldBatches(held)) {
        const delivery = yield* combineHeldMessages(parentThreadId, messages).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
        );
        if (delivery === null) continue;
        const ids = messages.map(({ messageId }) => heldId(messageId));
        let commandId = delivery.commandId;
        if (outbox) yield* outbox.groupHeldUpdates(ids, parentThreadId, commandId);
        const send = (mode: "auto" | "queue") =>
          threadManagement.sendToThread({
            projectId: delivery.projectId,
            commandId,
            threadId: parentThreadId,
            ...(delivery.senderThreadId === undefined
              ? {}
              : { senderThreadId: delivery.senderThreadId }),
            messageId: delivery.messageId,
            text: delivery.text,
            attachments: [],
            mode,
            createdBy: "agent",
            creationSource: "mcp",
          });
        // A held note was already accepted. Queue it if the parent opened a
        // question before delivery so it survives a long wait for the answer.
        const dispatch = Effect.suspend(() => send("auto")).pipe(
          Effect.catchTags({ OrchestratorSteerBlockedByQuestionError: () => send("queue") }),
        );
        let tries = 0;
        let refusals = 0;
        /** "again" once the lead has to be looked at anew: nothing of this batch arrived. */
        const attempt = Effect.gen(function* () {
          const arrived = Effect.suspend(() => alreadyDispatched(parentThreadId, commandId));
          if (tries++ > 0) {
            if (yield* arrived) return true;
            for (const message of new Map(messages.map((m) => [m.senderThreadId, m])).values())
              if ((yield* newLeadOf(parentThreadId, message)) !== null) return "again";
          }
          while (true) {
            const afterSequence = yield* threadManagement.getThreadEventSequence(parentThreadId);
            // Read from before dispatch so even an immediate unarchive is seen.
            const waitUntil = (eventType: "thread.unarchived" | "provider-turn.updated") =>
              Effect.gen(function* () {
                // The answer of an earlier try can be lost although the lead took the batch.
                if (yield* arrived) return true;
                yield* threadManagement
                  .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence })
                  .pipe(
                    Stream.filter(
                      (stored) => stored.event.type === eventType || changesLead(stored),
                    ),
                    Stream.take(1),
                    Stream.runDrain,
                  );
                return "again" as const;
              });
            const delivered = yield* dispatch.pipe(
              Effect.as(true),
              Effect.catchTags({
                ThreadManagementThreadArchivedError: () => waitUntil("thread.unarchived"),
                ThreadManagementProviderInstanceDisabledError: () =>
                  waitUntil("provider-turn.updated"),
                OrchestratorCommandPreviouslyRejectedError: () =>
                  Effect.succeed("refused" as const),
              }),
            );
            if (delivered !== "refused") return delivered;
            // A refused command stays refused, also once its reason is gone: the lead was
            // archived just then, or a read failed. It never arrived, so another one may.
            commandId = CommandId.make(`${delivery.commandId}:again:${++refusals}`);
            if (outbox) yield* outbox.groupHeldUpdates(ids, parentThreadId, commandId);
          }
        });
        const delivered = yield* attempt.pipe(
          crashAsError,
          Effect.tapError((error) =>
            isPermanentHeldParentError(error)
              ? Effect.void
              : Effect.logWarning("Retrying held subagent updates", { threadId: parentThreadId }),
          ),
          Effect.retry({
            schedule: heldRetry,
            while: (error) => !isPermanentHeldParentError(error),
          }),
          Effect.catchTags({
            ThreadManagementThreadNotFoundError: () => Effect.succeed(false),
            OrchestratorThreadAboveModeLimitError: () => Effect.succeed(false),
          }),
        );
        if (delivered === "again") return;
        // New updates can arrive during dispatch; acknowledge only this accepted group.
        if (delivered) {
          for (const { receipt, messageId } of messages) {
            if (receipt) recordAcceptedHeldReceipt(receipt.namespace, messageId, receipt);
          }
        }
        if (outbox)
          yield* outbox
            .settleHeldUpdates(ids, delivered)
            .pipe(Effect.retry(Schedule.spaced("5 seconds")));
        const members = new Set(messages.map((message) => message.messageId));
        const remaining = (heldByParent.get(parentThreadId) ?? []).filter(
          (message) => !members.has(message.messageId),
        );
        if (remaining.length === 0) heldByParent.delete(parentThreadId);
        else heldByParent.set(parentThreadId, remaining);
      }
    }).pipe(
      crashAsError,
      Effect.tapError(() =>
        Effect.logWarning("Retrying held subagent updates", { threadId: parentThreadId }),
      ),
      Effect.retry(heldRetry),
    );

  // Check at the deadline: a parent can exhaust its quota while updates are held.
  // Only the next live turn should then flush the batch. A reset alone is not consent to resume.
  /** True once the lead is to be woken, false once its notes have to be looked at again. */
  const idleWake = (parentThreadId: ThreadId, afterSequence: number) =>
    Effect.gen(function* () {
      const due = heldByParent.get(parentThreadId)?.[0]?.due;
      if (due === undefined) return false;
      const remaining = due - (yield* Clock.currentTimeMillis);
      if (remaining > 0) yield* Effect.sleep(remaining);
      const parent = yield* threadManagement.getThreadShell(parentThreadId);
      if (
        parent?.deletedAt !== null ||
        parent.status !== "failed" ||
        parent.lastErrorClass !== "usage_limit" ||
        !parent.usageLimitResetAt ||
        Date.parse(parent.usageLimitResetAt) <= (yield* Clock.currentTimeMillis)
      )
        return true;
      yield* passOnHeld(parentThreadId);
      if (!heldByParent.has(parentThreadId)) return false;
      const events = (eventType: "turn-item.updated" | "thread.deleted") =>
        threadManagement.streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence,
          eventType,
        });
      yield* Stream.merge(events("turn-item.updated"), events("thread.deleted")).pipe(
        Stream.filter(changesLead),
        Stream.take(1),
        Stream.runDrain,
      );
      return false;
    });

  const watchParent = (parentThreadId: ThreadId) =>
    Effect.gen(function* () {
      const afterSequence = yield* threadManagement.getThreadEventSequence(parentThreadId);
      // A turn may have started after the hold was decided but before this cursor.
      const parent = yield* threadManagement.getThreadRecords(parentThreadId, [
        "runs",
        "providerTurns",
      ]);
      if (hasSteerableTurn(parent)) return true;
      return yield* threadManagement
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.as(true),
          Effect.raceFirst(idleWake(parentThreadId, afterSequence)),
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("watching for a parent's next turn failed", {
          threadId: parentThreadId,
          cause,
        }).pipe(Effect.as(true)),
      ),
      Effect.flatMap((wake) => (wake ? deliverHeld(parentThreadId) : Effect.void)),
    );

  const startWatch = (parentThreadId: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (watchedParents.has(parentThreadId)) return Effect.void;
      watchedParents.add(parentThreadId);
      return watchParent(parentThreadId).pipe(
        Effect.repeat({ while: () => heldByParent.has(parentThreadId) }),
        // A note that came between the last look and here found this watcher still listed.
        Effect.ensuring(
          Effect.suspend(() => {
            watchedParents.delete(parentThreadId);
            return heldByParent.has(parentThreadId) ? startWatch(parentThreadId) : Effect.void;
          }),
        ),
        Effect.forkIn(layerScope),
      );
    });

  const addWaiting = (parentThreadId: ThreadId, message: WaitingNote) => {
    heldByParent.set(parentThreadId, [...(heldByParent.get(parentThreadId) ?? []), message]);
  };

  const watchNote = (parentThreadId: ThreadId, message: WaitingNote): Effect.Effect<void> =>
    Effect.suspend(() => {
      addWaiting(parentThreadId, message);
      return startWatch(parentThreadId);
    });

  const holdForParent = (parentThreadId: ThreadId, message: HeldParentMessage) => {
    const hold = Effect.gen(function* () {
      const note = addHeldMessage([], message)[0]!;
      const availableAt = DateTime.addDuration(yield* DateTime.now, HELD_PARENT_MESSAGE_MAX_WAIT);
      if (outbox) {
        // Serialize acceptance with archiving and deletion of the lead.
        const shell = yield* threadManagement.getThreadShell(parentThreadId);
        if (
          !shell ||
          shell.deletedAt !== null ||
          shell.archivedAt !== null ||
          shell.movedTo ||
          shell.moveImport
        )
          return yield* failure("thread_not_sendable", "This chat can no longer receive updates.");
        yield* outbox.enqueue([
          {
            id: heldId(note.messageId),
            threadId: parentThreadId,
            commandId: note.commandId,
            request: { type: "subagent-update.held", message: note },
            availableAt,
          },
        ]);
      }
      yield* watchNote(parentThreadId, { ...note, due: DateTime.toEpochMillis(availableAt) });
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : threadManagementFailure(error),
      ),
      Effect.uninterruptible,
    );
    return threadLocks ? threadLocks.withLock(parentThreadId, hold) : hold;
  };

  /** A caller-named project, which must exist before anything is recorded against it. */
  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failure("invalid_request", UNKNOWN_PROJECT_MESSAGE)),
          onSome: Effect.succeed,
        }),
      ),
    );

  /** Copy once under the recipient's id; an accepted retry needs no source file. */
  const withLocalAttachments = <A, R>(
    paths: ReadonlyArray<string> | undefined,
    sender: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    recipient: ThreadId,
    receipt: {
      commandId: CommandId;
      threadId: ThreadId;
      type: "message.dispatch" | "delegated_task.request";
    },
    send: (
      attachments: ReadonlyArray<ChatAttachment>,
      keepForRecovery: () => void,
    ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
  ) =>
    Effect.gen(function* () {
      if (!paths?.length) return yield* send([], () => {});
      if (sender === undefined)
        return yield* failure("invalid_request", "Local attachment paths require a sender thread.");
      return yield* threadManagement
        .withIntakeReceipt(receipt, (accepted, checkAccepted) =>
          Effect.gen(function* () {
            if (accepted) return yield* send([], () => {});
            const workspaceRoot =
              sender.thread.worktreePath ??
              (yield* requireProject(sender.thread.projectId)).workspaceRoot;
            const copies = yield* localFiles
              .copyToThread({
                paths,
                threadId: recipient,
                workspaceRoot,
                callerThreadId: sender.thread.id,
                attachmentAccess: callerAttachmentAccess(threadManagement, sender.thread),
              })
              .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
            let discard = copies.discard;
            return yield* send(copies.attachments, () => {
              discard = Effect.void;
            }).pipe(
              // Dispatch may commit before reporting failure. Check under the same
              // lock, before another retry can take ownership of different files.
              Effect.onError(() =>
                checkAccepted.pipe(
                  Effect.flatMap((committed) => (committed ? Effect.void : discard)),
                  Effect.ignore,
                ),
              ),
            );
          }),
        )
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (error) => Effect.fail(threadManagementFailure(error)),
          }),
        );
    });

  /** A client has no thread to inherit a model from, so it falls back to the project default. */
  // Resolved like the app does: the project's own choice, else the environment default,
  // else the machine's default harness/model when providers are known.
  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (
    project: Effect.Success<ReturnType<typeof requireProject>>,
    availableProviders?: ReadonlyArray<ServerProvider>,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const preferred =
      resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection ??
      (availableProviders === undefined
        ? null
        : nativeHarnessModelSelection(availableProviders, null));
    const selection =
      preferred && selectionMayBeHidden(settings, preferred)
        ? replaceHiddenModel(
            { settings, providers: availableProviders ?? (yield* providerRegistry.getProviders) },
            project.id,
            preferred,
          )
        : preferred;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;
  const secretCardLock = yield* Semaphore.make(1);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const unreadableThread = (threadId: ThreadId) => (error: unknown) =>
    failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`);

  /** The parts of a chat a tool needs. Load only those: a long chat has thousands of rows. */
  const loadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(Effect.mapError(unreadableThread(threadId)));

  /**
   * The caller's own thread and the most it may hand to threads it targets. A
   * thread caller is capped by its own modes; an OAuth client by the ceiling
   * chosen when it was approved.
   */
  const loadCaller = (scope: McpInvocationScope) =>
    Effect.gen(function* () {
      yield* requireCapability(scope);
      if (scope.thread === undefined) {
        return {
          parent: undefined,
          limits: {
            runtimeMode: clientRuntimeModeCeiling(scope.client),
            interactionMode: "default",
          } satisfies { runtimeMode: RuntimeMode; interactionMode: ProviderInteractionMode },
        } as const;
      }
      // Its live run and settings. Whoever needs the chat's history reads that part itself.
      const parent = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["runs"], { activeRunsOnly: true })
        .pipe(Effect.mapError(unreadableThread(scope.thread.threadId)));
      return {
        parent,
        limits: {
          runtimeMode: parent.thread.runtimeMode,
          interactionMode: parent.thread.interactionMode,
        },
      } as const;
    });

  const requireThreadCaller = (scope: McpInvocationScope, operation: string) =>
    requireCapability(scope).pipe(Effect.andThen(requireThreadScope(scope, operation)));

  const loadActiveCaller = (scope: McpInvocationScope, operation: "request_secret") =>
    Effect.gen(function* () {
      const threadScope = yield* requireThreadCaller(scope, operation);
      const parent = yield* threadManagement
        .getThreadRecords(threadScope.thread.threadId, ["runs"], { activeRunsOnly: true })
        .pipe(Effect.mapError(threadManagementFailure));
      return { scope: threadScope, parent } as const;
    });

  /** A target project: the one passed, else the calling thread's. */
  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(
            failure(
              "target_required",
              "Pass projectId: this MCP client is not running inside a SSHCode thread.",
            ),
          );

  /** Only a subagent sending to its parent has to check for a turn to steer here. */
  const loadTargetThread = (threadId: ThreadId, checkSteering = false) =>
    Effect.gen(function* () {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* missingChat(threadId);
      }
      const target = { projectId: shell.projectId, threadId };
      return yield* checkSteering
        ? threadManagement
            .getProjectThreadRecords(target, ["runs", "providerTurns"], {
              activeRunsOnly: true,
              runningProviderTurnsOnly: true,
            })
            .pipe(Effect.mapError(threadManagementFailure))
        : threadManagement.getProjectThreadRecords(target, []).pipe(
            Effect.map((records) => ({ ...records, runs: [], providerTurns: [] })),
            Effect.mapError(threadManagementFailure),
          );
    });

  const loadScopedThread = (
    scope: McpInvocationScope,
    threadId: OrchestratorMcpThreadReference,
    sending = false,
  ) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller(scope);
      if (caller.parent !== undefined && threadId === caller.parent.thread.id) {
        return { ...caller, target: { ...caller.parent, providerTurns: [] } } as const;
      }
      const resolvedId = yield* resolveTaskThreadReference(
        threadManagement,
        caller.parent?.thread.id,
        threadId,
        scope.environmentId,
      );
      yield* refuseLinkedSubagentPeer(threadManagement, caller.parent?.thread, resolvedId);
      yield* refuseOutsideLinkedTree(threadManagement, caller.parent?.thread, resolvedId);
      const target = yield* loadTargetThread(
        resolvedId,
        sending &&
          caller.parent !== undefined &&
          isLocalSubagentOf(caller.parent.thread, resolvedId),
      );
      return { ...caller, target } as const;
    });

  /**
   * A thread caller writes to another thread only while its own run is live,
   * so a credential that outlived its session cannot reach across threads.
   */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  /** Scheduled work outside the caller's own project needs the same live run. */
  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(failure("parent_not_active", TURN_ENDED))
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    threadManagement.getThreadShell(parent.thread.id).pipe(
      Effect.flatMap((shell) =>
        shell === null ||
        shell.archivedAt !== null ||
        shell.activeRunId !== null ||
        shell.latestRunId === null ||
        shell.providerInstanceId !== scope.thread?.providerInstanceId ||
        !hasPendingBackgroundSubagent(shell.pendingBackgroundTasks)
          ? Effect.succeed(undefined)
          : threadManagement
              .getThreadRecords(parent.thread.id, ["runs"], { runIds: [shell.latestRunId] })
              .pipe(Effect.map(({ runs }) => runs[0])),
      ),
      Effect.mapError(threadManagementFailure),
    );

  /** The chat a send may reach only because the owner of the linked chat calling attached it. */
  const ownerAttachedTo = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    reference: OrchestratorMcpThreadReference,
  ) {
    if (
      scope.thread === undefined ||
      !(yield* threadManagement.mayHaveThreadLink(scope.thread.threadId))
    )
      return undefined;
    const caller = yield* threadManagement
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (caller === null || caller.deletedAt !== null || linksOf(caller).length === 0)
      return undefined;
    return yield* refuseOutsideLinkedTree(
      threadManagement,
      caller,
      yield* resolveTaskThreadReference(
        threadManagement,
        caller.id,
        reference,
        scope.environmentId,
      ),
      undefined,
      { threads: threadManagement, scope },
    );
  });

  /**
   * The one send a linked chat makes outside its links. Another person's agent may read what comes
   * back, so nothing about the attached chat does: an accepted message has one answer, also when
   * it is sent again, and whatever stops it there is one refusal.
   */
  const sendToAttachedChat = Effect.fn("OrchestratorMcpService.sendToAttachedChat")(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
    attached: AttachedChat,
  ) {
    const { parent, limits } = yield* loadCaller(scope);
    if (parent === undefined) return yield* attachedChatClosed();
    if (input.attachmentPaths?.length)
      return yield* failure("capability_denied", LINK_PEER_TEXT_ONLY);
    // Restart would interrupt the other chat's turn, which a link never allows.
    if (input.mode === "restart")
      return yield* failure("capability_denied", LINK_PEER_RESTART_DENIED);
    const mode = input.mode ?? "auto";
    const ids = {
      scope,
      requestKey: yield* requestKey(input.clientRequestId),
      operation: `attached-send:${attached.environmentId}:${attached.threadId}`,
    };
    const commandId = stableCommandId(ids);
    const messageId = stableOperationMessageId(ids);
    // As across a link, the same words whether it started a turn, joined one or waits.
    const sent = {
      threadId: attached.threadId,
      messageId,
      status: null,
      delivery: "queued",
      notice: LINK_ATTACHED_SEND_NOTICE,
    } satisfies OrchestratorMcpThreadSendResult;
    if (
      acceptedHeldByNamespace.get(scope.requestNamespace)?.get(messageId)?.targetId ===
      attached.threadId
    )
      return sent;

    const here = attached.environmentId === scope.environmentId;
    const callerMaySend = requireOwnerAttachedChat(threadManagement, scope, attached, limits);
    const currentGrant = yield* callerMaySend;
    const freeGrantMessageId = currentGrant.grantMessageIds.find(
      (grantMessageId) =>
        !usedAttachedGrants.has(
          attachedGrantKey(parent.thread.id, currentGrant.runId, grantMessageId, currentGrant),
        ),
    );
    if (freeGrantMessageId === undefined) {
      return yield* failure("capability_denied", ATTACHED_SEND_ALREADY_USED);
    }
    const grantKey = attachedGrantKey(
      parent.thread.id,
      currentGrant.runId,
      freeGrantMessageId,
      currentGrant,
    );
    // Reserve synchronously before any I/O so concurrent calls in the same turn cannot race
    // past the one-message-per-attachment limit.
    setAttachedGrantState(grantKey, { messageId, state: "in-flight" });
    const releaseInFlightGrant = () => {
      const current = usedAttachedGrants.get(grantKey);
      if (current?.state === "in-flight" && current.messageId === messageId) {
        usedAttachedGrants.delete(grantKey);
      }
    };
    const recheckCallerGrant = callerMaySend.pipe(
      Effect.flatMap((fresh) =>
        fresh.runId === currentGrant.runId && fresh.grantMessageIds.includes(freeGrantMessageId)
          ? Effect.void
          : Effect.fail(failure("capability_denied", ATTACHED_SEND_ALREADY_USED)),
      ),
    );
    // Asked now, and again right before the message reaches the other chat.
    const recheck = recheckCallerGrant.pipe(
      Effect.andThen(
        here ? requireAttachedChatOpen(threadManagement, attached.threadId, limits) : Effect.void,
      ),
    );
    yield* recheck.pipe(
      Effect.tapError(() => Effect.sync(releaseInFlightGrant)),
      Effect.onInterrupt(() => Effect.sync(releaseInFlightGrant)),
    );
    const deliver = Effect.gen(function* () {
      // A chat of another environment has no thread here to send to.
      if (!here) return yield* attachedChatClosed();
      const otherPerson = yield* reachesOtherPerson(parent.thread, threadManagement.getThreadShell);
      const chat = yield* threadManagement.getThreadShell(attached.threadId);
      if (chat === null) return yield* attachedChatClosed();
      const dispatch = (sendMode: typeof mode) =>
        threadManagement.sendToThread({
          projectId: chat.projectId,
          commandId,
          threadId: chat.id,
          messageId,
          senderThreadId: parent.thread.id,
          senderLabel: linkedSenderLabel(`“${linkPeerTitle(parent.thread.title)}”`, otherPerson),
          text: input.message,
          attachments: [],
          mode: sendMode,
          createdBy: "agent",
          creationSource: "mcp",
        });
      return yield* dispatch(mode).pipe(
        Effect.catchTags({
          ThreadManagementNoSteerableRunError: (error) =>
            error.mode === "steer" ? dispatch("auto") : Effect.fail(error),
        }),
        Effect.provideService(DispatchModeLimit, {
          ...limits,
          callerThreadId: parent.thread.id,
          recheck,
        }),
      );
    });
    yield* deliver.pipe(
      Effect.onInterrupt(() => Effect.sync(releaseInFlightGrant)),
      Effect.catch(() => {
        releaseInFlightGrant();
        // The caller hears what changed about itself; everything else is the other chat's.
        return callerMaySend.pipe(Effect.andThen(Effect.fail(attachedChatClosed())));
      }),
    );
    setAttachedGrantState(grantKey, { messageId, state: "sent" });
    if (input.clientRequestId !== undefined)
      recordAcceptedHeldReceipt(scope.requestNamespace, messageId, { targetId: attached.threadId });
    return sent;
  });

  const loadReadableThread = (
    scope: McpInvocationScope,
    reference: OrchestratorMcpThreadReference,
    runLimit: number,
  ) =>
    Effect.gen(function* () {
      const { parent } = yield* loadCaller(scope);
      const threadId = yield* resolveTaskThreadReference(
        threadManagement,
        parent?.thread.id,
        reference,
        scope.environmentId,
      );
      yield* refuseLinkedSubagentPeer(threadManagement, parent?.thread, threadId);
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      yield* refuseOutsideLinkedTree(threadManagement, parent?.thread, threadId, shell);
      if (shell === null || shell.deletedAt !== null) return yield* missingChat(reference);
      // Only acknowledging a child's report needs its earlier turns, prompts and transfers.
      const ownChild = parent !== undefined && isLocalSubagentOf(shell, parent.thread.id);
      const target = yield* threadManagement
        .getProjectThreadRecords(
          { projectId: shell.projectId, threadId },
          ownChild
            ? ["runs", "messages", "runtimeRequests", "contextTransfers"]
            : ["runs", "runtimeRequests"],
          {
            pendingRuntimeRequestsOnly: true,
            messageRoles: ownChild ? ["user"] : [],
            ...(ownChild ? {} : { recentRunLimit: runLimit }),
          },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent: ownChild ? parent : undefined, target, shell } as const;
    });

  /** The timeline item of a message, for an agent that names one by its message id. */
  const messageItemId = (threadId: ThreadId, reference: string) =>
    Effect.gen(function* () {
      const messageId = MessageId.make(reference);
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
      });
      const message = messages.find(({ id }) => id === messageId);
      if (message === undefined) return undefined;
      // By its run, which is indexed: a long chat has too many items to look through.
      const inRun = (filter: { readonly turnItemMessageIds?: ReadonlyArray<MessageId> }) =>
        threadManagement
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [message.runId],
            turnItemTypes: ["user_message", "assistant_message"],
            ...filter,
          })
          .pipe(Effect.map(({ turnItems }) => turnItems[0]?.id));
      const own = yield* inRun({ turnItemMessageIds: [messageId] });
      // The app's own notes, such as a finished monitor, have no item: open what the agent said to it.
      return own ?? (message.runId === null ? undefined : yield* inRun({}));
    }).pipe(Effect.mapError(threadManagementFailure));

  const loadProviders = providerRegistry.getProviders;

  /** An empty listing for a guessed id reads like a provider without models or limits. */
  const requireKnownProvider = (
    providers: ReadonlyArray<ServerProvider>,
    instanceId: ServerProvider["instanceId"],
  ) =>
    providers.some((provider) => provider.instanceId === instanceId)
      ? Effect.void
      : Effect.fail(
          failure(
            "invalid_request",
            `No provider "${instanceId}". Use one of: ${providers
              .flatMap((provider) => (provider.enabled ? [provider.instanceId] : []))
              .join(", ")}.`,
          ),
        );

  const callerMaxWaitTimeoutMs = (scope: McpInvocationScope) =>
    Effect.gen(function* () {
      const instanceId = scope.thread?.providerInstanceId;
      if (instanceId === undefined) return MAX_WAIT_TIMEOUT_MS;
      const providers = yield* loadProviders.pipe(Effect.orElseSucceed(() => []));
      const driver = providers.find((p) => p.instanceId === instanceId)?.driver ?? instanceId;
      if (driver !== "antigravity" && driver !== "antigravity_pro") return MAX_WAIT_TIMEOUT_MS;
      return ANTIGRAVITY_MAX_WAIT_TIMEOUT_MS;
    });

  const resolveWaitBudget = (input: {
    readonly callStartedAtMs: number;
    readonly requestedTimeoutMs: number;
    readonly maxWaitMs: number;
    readonly callDeadlineMs?: number;
  }) =>
    Effect.map(Clock.currentTimeMillis, (nowMs) => {
      const deadlineMs =
        input.callDeadlineMs ??
        (input.maxWaitMs < MAX_WAIT_TIMEOUT_MS
          ? input.callStartedAtMs + input.maxWaitMs
          : undefined);
      if (deadlineMs === undefined) {
        return {
          timeoutMs: input.requestedTimeoutMs,
          cappedByAgentLimit: false,
          limitMs: input.maxWaitMs,
          deadlineMs: undefined,
        };
      }
      const remainingMs = Math.max(0, deadlineMs - nowMs);
      return {
        timeoutMs: Math.min(input.requestedTimeoutMs, remainingMs),
        cappedByAgentLimit: input.requestedTimeoutMs > remainingMs,
        limitMs: input.maxWaitMs,
        deadlineMs,
      };
    });

  // Capabilities pages a long catalog, so its first page should hold the
  // models the user picks: favorites in their saved order, then the picker's
  // custom order, then catalog order.
  const orderModelsForListing = <T extends { readonly slug: string }>(
    provider: ServerProvider,
    models: ReadonlyArray<T>,
    modelPreferences: ModelPreferences["providerModelPreferences"],
    favorites: ModelPreferences["favorites"],
  ): ReadonlyArray<T> => {
    const favoriteRank = new Map(
      favorites
        .filter((favorite) => favorite.provider === provider.instanceId)
        .map((favorite, index) => [favorite.model, index] as const),
    );
    const orderRank = new Map(
      (modelPreferences[provider.instanceId]?.modelOrder ?? []).map(
        (slug, index) => [slug, index] as const,
      ),
    );
    const rank = (ranks: ReadonlyMap<string, number>, slug: string) =>
      ranks.get(slug) ?? Number.POSITIVE_INFINITY;
    return models
      .map((model, index) => ({ model, index }))
      .sort(
        (left, right) =>
          rank(favoriteRank, left.model.slug) - rank(favoriteRank, right.model.slug) ||
          rank(orderRank, left.model.slug) - rank(orderRank, right.model.slug) ||
          left.index - right.index,
      )
      .map(({ model }) => model);
  };

  /**
   * Instance ids the adapter registry resolves — the same lookup a
   * `delegated_task.request` performs when it runs. Capability reporting and
   * target resolution must not advertise a set narrower (or wider) than what
   * dispatch can actually serve.
   */
  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  const assertTargetEnabledForProject = (
    projectId: ProjectId,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  // Provider snapshots can be stale when no client is in the foreground.
  const resolveTargetRechecking = (input: Parameters<typeof resolveTarget>[0]) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined ? input.defaultSelection?.instanceId : undefined);
    const resolved = resolveTarget(input);
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable",
        () =>
          providerRegistry
            .refreshInstance(instanceId)
            .pipe(Effect.flatMap((providers) => resolveTarget({ ...input, providers }))),
      ),
    );
  };

  const resolveTarget = (input: {
    readonly projectId: ProjectId;
    readonly defaultSelection: ModelSelection | undefined;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    /**
     * Skips the per-candidate project-enablement check in driver-only
     * resolution. Set only when the command that will dispatch this target
     * already has a receipt: that dispatch can only replay the recorded
     * result, never start anything new, so filtering candidates by the
     * project's current settings would just refuse a retry that does no new
     * work. For the same reason it skips the older-model refusal. Never set
     * this for a resolution whose dispatch uses a different command id than
     * the one checked for a receipt.
     */
    readonly skipProjectEnablementFilter?: boolean;
    /**
     * Auto picked the target. It chose the model; its account comes from figures a burst of
     * subagents has moved on from since, so the account is balanced here like any other.
     */
    readonly routed?: boolean;
    /** The agent's title and reason, which can name a mode it left out of the options. */
    readonly words?: ReadonlyArray<string | undefined>;
  }): Effect.Effect<ResolvedTarget, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      const requestedInstanceId = input.target?.providerInstanceId;
      const requestedDriver = input.target?.driverKind;
      const inheritedSelection = input.defaultSelection;
      const defaultProvider = input.providers.find(
        (candidate) => candidate.instanceId === inheritedSelection?.instanceId,
      );
      const inheritDriverSelection =
        inheritedSelection !== undefined &&
        (input.target?.model === undefined ||
          input.target.model.trim().toLowerCase() === "default") &&
        requestedDriver === defaultProvider?.driver &&
        defaultProvider?.continuation?.groupKey !== undefined;
      const inheritedSelectionOn = (candidate: ServerProvider) =>
        candidate.instanceId === inheritedSelection?.instanceId ||
        (candidate.driver === defaultProvider?.driver &&
          defaultProvider?.continuation?.groupKey !== undefined &&
          candidate.continuation?.groupKey === defaultProvider.continuation.groupKey)
          ? inheritedSelection
          : undefined;
      // "default" is a sentinel unless this catalog actually lists that slug.
      const requestedModelOn = (candidate: ServerProvider) =>
        input.target?.model?.trim().toLowerCase() === "default" &&
        !candidate.models.some((entry) => entry.slug === input.target?.model)
          ? undefined
          : input.target?.model === undefined
            ? undefined
            : (antigravitySuffixedModel(candidate, input.target.model)?.model ??
              input.target.model);
      const modelOn = (candidate: ServerProvider) =>
        requestedModelOn(candidate) ??
        inheritedSelectionOn(candidate)?.model ??
        candidate.models[0]?.slug;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const acceptsModel = accountAcceptsModel(settings, input.projectId);
      const now = yield* Clock.currentTimeMillis;
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const otherPlans = (candidate: ServerProvider, model: string | undefined) =>
        model === undefined
          ? ""
          : otherPlanNote({
              provider: candidate,
              model,
              providers: input.providers,
              supportsOrchestrationV2: ({ instanceId }) =>
                orchestrationCapableInstanceIds.has(instanceId),
              acceptsModel,
              now,
            });
      let instanceId = requestedInstanceId;

      if (instanceId === undefined && requestedDriver !== undefined) {
        const candidates = input.providers.filter(
          (provider) =>
            provider.driver === requestedDriver &&
            orchestrationCapableInstanceIds.has(provider.instanceId),
        );
        if (candidates.length === 0) {
          return yield* failure(
            "provider_unavailable",
            `No V2 provider adapter is registered for driver ${requestedDriver}.`,
          );
        }
        // Inherit the parent's instance only when it can actually serve the
        // child; an unavailable parent yields to a healthy instance of the
        // requested driver rather than failing the delegation. An instance
        // the project turned off cannot serve either, so selection skips it
        // for the next candidate instead of failing the enablement check.
        const readyCandidates = candidates.filter((candidate) => {
          if (providerConstraints(candidate, true).length > 0) return false;
          const modelId = modelOn(candidate);
          if (
            input.skipProjectEnablementFilter !== true &&
            modelId !== undefined &&
            !(input.target?.userNamedModel && requestedModelOn(candidate) !== undefined) &&
            !acceptsModel(candidate, modelId)
          )
            return false;
          if (
            !inheritDriverSelection ||
            requestedModelOn(candidate) !== undefined ||
            input.skipProjectEnablementFilter === true
          )
            return true;
          const model = candidate.models.find((entry) => entry.slug === inheritedSelection.model);
          return (
            candidate.continuation?.groupKey === defaultProvider?.continuation?.groupKey &&
            model !== undefined &&
            invalidOptionSelections(
              agentTargetOptions(
                model.capabilities?.optionDescriptors,
                input.target?.options,
                inheritedSelection.options,
              ) ?? [],
              model.capabilities?.optionDescriptors,
            ).length === 0
          );
        });
        const healthy = readyCandidates.filter(
          (candidate) =>
            input.skipProjectEnablementFilter === true ||
            (accountUnavailable(candidate, now, modelOn(candidate)) === undefined &&
              heldAsBackup(candidate, input.providers, now, modelOn(candidate)) === undefined),
        );
        const healthyCandidates =
          healthy.length > 0
            ? healthy
            : readyCandidates.filter((candidate) => candidate.recentFailure?.outOfCredit);
        // With balancing off, surface the inherited account's refusal to the caller.
        const inheritedCandidate = (
          settings.balanceAccounts ? healthyCandidates : readyCandidates
        ).find((candidate) => candidate.instanceId === inheritedSelection?.instanceId);
        const orderedCandidates = [
          ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
          ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
        ];
        const listsModel = (candidate: ServerProvider) =>
          candidate.models.some((entry) => entry.slug === requestedModelOn(candidate));
        for (const candidate of [
          ...orderedCandidates.filter(listsModel),
          ...orderedCandidates.filter((candidate) => !listsModel(candidate)),
        ]) {
          const enabledForProject =
            input.skipProjectEnablementFilter === true ||
            (yield* threadManagement.isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: candidate.instanceId,
            }));
          if (enabledForProject) {
            instanceId = candidate.instanceId;
            break;
          }
        }
        if (instanceId === undefined) {
          return yield* failure(
            "provider_unavailable",
            healthyCandidates.length === 0
              ? `No available V2 provider instance for driver ${requestedDriver}.${inheritDriverSelection ? ` Inherited model ${inheritedSelection.model} and options require a compatible account in the same group.` : ""}${candidates
                  .map((candidate) => {
                    const account = accountUnavailable(candidate, now, modelOn(candidate));
                    return account
                      ? ` ${candidate.instanceId}: ${account.reason}${account.recheckAt ? ` Recheck ${account.recheckAt}.` : ""}`
                      : "";
                  })
                  .join("")}${
                  readyCandidates[0] === undefined
                    ? ""
                    : otherPlans(readyCandidates[0], modelOn(readyCandidates[0]))
                }`
              : `No instance of driver ${requestedDriver} is enabled for this project.`,
          );
        }
      }
      instanceId ??= inheritedSelection?.instanceId;
      if (instanceId === undefined) {
        return yield* failure(
          "invalid_request",
          "Pass a target provider or set a project default model.",
        );
      }

      let provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
      if (provider === undefined) {
        return yield* failure(
          "provider_unavailable",
          `Provider instance ${instanceId} is not registered.`,
        );
      }
      if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
        return yield* failure(
          "invalid_request",
          `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
        );
      }
      const heldBackup =
        input.target?.userNamedAccount === true || input.skipProjectEnablementFilter === true
          ? undefined
          : heldAsBackup(provider, input.providers, now, modelOn(provider));
      if (heldBackup !== undefined) return yield* failure("account_unavailable", heldBackup);
      let account = accountUnavailable(provider, now, modelOn(provider));
      const refusal = activeProviderFailure(provider, now, modelOn(provider))?.kind;
      // Running out of credit only warns. A sign-out refuses even once it has no recheck time.
      const accountFailure =
        account !== undefined &&
        input.skipProjectEnablementFilter !== true &&
        (account.recheckAt !== undefined || refusal === "authentication_error")
          ? failure(
              "account_unavailable",
              (account.recheckAt === undefined
                ? account.reason
                : `${account.reason} Recheck ${account.recheckAt}.`) +
                otherPlans(provider, modelOn(provider)),
            )
          : undefined;
      if (
        accountFailure &&
        refusal !== "usage_limit" &&
        (refusal !== "authentication_error" || input.target?.providerInstanceId !== undefined)
      ) {
        return yield* accountFailure;
      }
      // Defer usage-limit refusals, and sign-outs on an account the agent did not name, until
      // a sibling can be considered, while preserving the original refusal if the target
      // cannot otherwise resolve.
      const rejectTarget = (code: OrchestratorMcpFailure["code"], message: string) =>
        accountFailure ?? failure(code, message);
      const canBalanceSignedOut =
        settings.balanceAccounts &&
        input.target?.providerInstanceId === undefined &&
        input.target?.userNamedAccount !== true &&
        input.skipProjectEnablementFilter !== true &&
        provider.auth.status === "unauthenticated" &&
        provider.enabled &&
        provider.installed &&
        isProviderAvailable(provider) &&
        orchestrationCapableInstanceIds.has(provider.instanceId) &&
        provider.continuation?.groupKey !== undefined;
      let deferredFailure: OrchestratorMcpFailure | undefined;
      const constraints = providerConstraints(
        provider,
        orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (constraints.length > 0) {
        const constraintFailure = rejectTarget(
          "provider_unavailable",
          `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
        );
        if (!canBalanceSignedOut) {
          return yield* constraintFailure;
        }
        deferredFailure = constraintFailure;
      }

      const providerSelection = inheritedSelectionOn(provider);
      const requestedModel = requestedModelOn(provider);
      const model = modelOn(provider);
      if (model === undefined) {
        return yield* (
          deferredFailure ??
            rejectTarget(
              "model_unavailable",
              `Provider ${instanceId} has no model to inherit. Pass target.model.`,
            )
        );
      }
      const advertised = provider.models.find((candidate) => candidate.slug === model);
      // A recorded retry does no new work. An empty catalog may also represent
      // a harness with user-supplied custom IDs, but that requires an exact
      // user request, never implicit inheritance of an unknown parent model.
      const explicitCustom =
        provider.models.length === 0 &&
        requestedModel !== undefined &&
        input.target?.userNamedModel === true;
      if (
        !advertised &&
        !explicitCustom &&
        input.skipProjectEnablementFilter !== true &&
        !(canBalanceSignedOut && provider.models.length === 0)
      ) {
        // A model the installed CLI is too old for: retrying another slug will not help.
        const updateRequired = provider.updateRequiredModels?.find(
          (candidate) => candidate.slug === model,
        );
        if (updateRequired !== undefined) {
          const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);
          return yield* rejectTarget(
            "model_unavailable",
            `Model ${model} needs provider ${instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${provider.version === null ? "an unknown version" : withV(provider.version)}. Ask the user to update it or point the provider's binary path at a newer install.`,
          );
        }
        const omittedInstanceHint = (() => {
          if (
            requestedInstanceId !== undefined ||
            requestedDriver !== undefined ||
            requestedModel === undefined
          )
            return "";
          const slash = requestedModel.indexOf("/");
          if (slash > 0) {
            const prefix = requestedModel.slice(0, slash);
            const suffix = requestedModel.slice(slash + 1);
            const other = input.providers.find(
              (candidate) =>
                candidate.instanceId === prefix &&
                candidate.models.some((entry) => entry.slug === suffix),
            );
            if (other !== undefined) {
              return ` Pass target.providerInstanceId: "${other.instanceId}" and target.model: "${suffix}" separately.`;
            }
          }
          const matchingInstances = input.providers
            .filter(
              (candidate) =>
                candidate.instanceId !== instanceId &&
                candidate.enabled &&
                candidate.models.some((entry) => entry.slug === requestedModel),
            )
            .map((candidate) => candidate.instanceId)
            .slice(0, 3);
          return matchingInstances.length > 0
            ? ` Omitted providerInstanceId inherited ${instanceId}; ${requestedModel} is on ${matchingInstances.join(", ")}. Pass both providerInstanceId and model.`
            : "";
        })();
        return yield* rejectTarget(
          "model_unavailable",
          `Model ${model} is unavailable on ${instanceId}.${omittedInstanceHint}${advertisedModelsHint(provider.models, model)} Use an exact orchestrator_capabilities id, including for inheritance. Empty catalogs allow custom ids only if user-named with target.userNamedModel:true.`,
        );
      }
      const supersessions =
        input.target?.userNamedModel !== true &&
        input.skipProjectEnablementFilter !== true &&
        input.routed !== true
          ? supersededFor(input.providers)
          : undefined;
      if (input.target?.userNamedModel !== true && input.skipProjectEnablementFilter !== true) {
        const newer = supersessions?.get(modelRankingSelectionKey({ instanceId, model }));
        const gone = advertised?.unavailableReason;
        if (gone !== undefined) {
          return yield* rejectTarget(
            "model_unavailable",
            `${model} on ${instanceId} failed as gone: ${gone} Choose a current model. Pass target.userNamedModel: true only if the user asked for ${model} by name.`,
          );
        }
        if (newer !== undefined || advertised?.isLegacy) {
          return yield* rejectTarget(
            "model_unavailable",
            `${model} is ${newer ? `an older version of ${newer.model} on ${newer.instanceId}; use ${newer.model}` : `a legacy model on ${instanceId}; choose a current model`}. Retry the current model or pick another current line or provider if unavailable. An older-version exception requires a concrete valid reason. Pass target.userNamedModel: true only when the user asked for ${model} by name, and explain that exact request.`,
          );
        }
        const ruledOut =
          requestedModel === undefined || input.routed === true
            ? undefined
            : AutoModel.ruledOutPick(
                Option.getOrUndefined(modelRouting),
                input.target,
                model,
                instanceId,
              );
        if (ruledOut !== undefined) return yield* rejectTarget("model_unavailable", ruledOut);
      }

      const suffixThinking =
        input.target?.model === undefined
          ? undefined
          : antigravitySuffixedModel(provider, input.target.model)?.thinking;
      const inheritedOptions =
        model === providerSelection?.model ? providerSelection.options : undefined;
      const descriptors = provider.models.find((candidate) => candidate.slug === model)
        ?.capabilities?.optionDescriptors;
      const namedMode = namedReasoningMode(model, descriptors, input.words ?? []);
      const requestedOptions = agentTargetOptions(
        descriptors,
        input.target?.options,
        inheritedOptions,
        suffixThinking ?? namedMode,
      );
      if (requestedOptions !== undefined) {
        const invalid = invalidOptionSelections(requestedOptions, descriptors);
        if (invalid.length > 0) {
          return yield* rejectTarget(
            "invalid_request",
            `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
          );
        }
      }

      let modelSelection: ModelSelection =
        requestedOptions === undefined
          ? { instanceId, model }
          : { instanceId, model, options: requestedOptions };
      let planNotice: string | undefined;
      // A recorded retry does no new work.
      if (input.skipProjectEnablementFilter !== true) {
        const hidden =
          selectionMayBeHidden(settings, modelSelection) &&
          !(input.target?.userNamedModel && requestedModel !== undefined) &&
          isModelHidden(settings, provider, model);
        const hiddenRefusal = hidden
          ? rejectTarget(
              "model_unavailable",
              `${model} is hidden or switched off for ${instanceId}.`,
            )
          : undefined;
        if (
          hiddenRefusal &&
          (requestedInstanceId !== undefined ||
            !settings.balanceAccounts ||
            input.target?.userNamedAccount)
        )
          return yield* hiddenRefusal;
        const moved = yield* pickDelegatedAccount(accountLoad, {
          provider,
          modelSelection,
          excludeCurrent: hidden,
          target: input.target,
          routed: input.routed === true,
          providers: input.providers,
          balance: settings.balanceAccounts,
          acceptsModel,
          rulesOut,
          supportsOrchestrationV2: (id) => orchestrationCapableInstanceIds.has(id),
          enabledForProject: (id) =>
            threadManagement.isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: id,
            }),
        });
        if (moved) {
          planNotice = moved.notice;
          provider = moved.provider;
          instanceId = moved.provider.instanceId;
          account = undefined;
          deferredFailure = undefined;
          modelSelection = { ...modelSelection, instanceId };
        } else if (hiddenRefusal) {
          return yield* hiddenRefusal;
        }
      }
      if (deferredFailure) return yield* deferredFailure;
      if (accountFailure && account !== undefined) return yield* accountFailure;
      // An inherited selection can carry the option too, so the resolved one is what counts.
      const modelFailure = (yield* providerRegistry.getModelFailures).get(
        modelRankingSelectionKey({ instanceId, model }),
      );
      const notice = [
        planNotice,
        provider.recentFailure?.outOfCredit && account ? account.reason : undefined,
        modelFailure === undefined ? undefined : modelFailureNotice(model, modelFailure),
        trainingNotice(provider, modelSelection),
        namedMode !== undefined && requestedOptions?.includes(namedMode)
          ? `Set ${namedMode.id}: ${namedMode.value}, which you named beside the model.`
          : undefined,
      ]
        .filter((part) => part !== undefined)
        .join(" ");
      return {
        modelSelection,
        ...(notice.length > 0 ? { notice } : {}),
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined
      ? crypto.randomUUIDv4().pipe(Effect.orDie)
      : Effect.succeed(clientRequestId);

  /** This turn, then the turns it goes on for since a restart or a retry, newest first. */
  const continuedTurns = Effect.fn("OrchestratorMcpService.continuedTurns")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const ids: RunId[] = [];
    let turn: OrchestrationV2Run | undefined = run;
    while (turn !== undefined && !ids.includes(turn.id)) {
      ids.push(turn.id);
      const previousId: RunId | undefined =
        turn.restartContinuationOfRunId ?? turn.providerRetryContinuationOfRunId;
      if (previousId === undefined) break;
      const previous: { readonly runs: ReadonlyArray<OrchestrationV2Run> } = yield* threadManagement
        .getThreadRecords(threadId, ["runs"], { runIds: [previousId] })
        .pipe(Effect.mapError(threadManagementFailure));
      turn = previous.runs.find((candidate) => candidate.id === previousId);
    }
    return ids;
  });

  // A refused start left nothing behind. Follow the same sequence of tries in a prior session
  // as in the current one: a key ending in "#2" can also be a different key the lead chose.
  const delegationAttempt = Effect.fnUntraced(function* (
    key: string,
    commandFor: (requestKey: string) => CommandId,
  ) {
    for (let attempt = 1; ; attempt++) {
      const commandId = commandFor(delegateAttemptKey(key, attempt));
      if (
        !(yield* threadManagement.hasReceipt(commandId)) ||
        (yield* threadManagement.hasReceipt(commandId, { acceptedOnly: true }))
      )
        return commandId;
    }
  });

  /**
   * The command that started a subagent under `key` before a restart cut this turn off. The agent's
   * program comes back with a new request namespace, so its retry would start the work twice.
   */
  const delegationBeforeRestart = Effect.fn("OrchestratorMcpService.delegationBeforeRestart")(
    function* (scope: McpThreadInvocationScope, run: OrchestrationV2Run, key: string) {
      const threadId = scope.thread.threadId;
      const suffix = encodeURIComponent(`:delegate-task:${encodeRequestPart(key)}`);
      // An unpaired surrogate makes encodeRequestPart quote the whole key, including its number.
      const retryPrefix = encodeURIComponent(
        `:delegate-task:${key.isWellFormed() ? encodeRequestPart(key + "#") : "%u"}`,
      );
      const started = (yield* threadManagement
        .getOwnSubagentIds(threadId)
        .pipe(Effect.mapError(threadManagementFailure))).filter(
        ({ id }) => id.endsWith(suffix) || id.includes(retryPrefix),
      );
      if (started.length === 0) return undefined;
      started.reverse();
      for (const turnId of yield* continuedTurns(threadId, run)) {
        for (const { id, runId } of started) {
          if (runId !== turnId) continue;
          const command = CommandId.make(
            decodeURIComponent(id.slice(DELEGATED_TASK_PREFIX.length)),
          );
          if (id.endsWith(suffix)) return command;
          const prefix = command.slice(0, command.lastIndexOf(":") + 1);
          const expected = yield* delegationAttempt(key, (requestKey) =>
            CommandId.make(prefix + encodeRequestPart(requestKey)),
          );
          if (expected === command) return command;
        }
      }
      return undefined;
    },
  );

  const taskOwesCompletionWake = (
    task: OrchestrationV2Subagent,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const run = parent.runs.find((run) => run.id === task.runId);
    return (
      run !== undefined &&
      parent.thread.archivedAt == null &&
      parent.thread.deletedAt == null &&
      (run.delegatedCompletion === undefined || run.delegatedCompletion.disposition === "open") &&
      task.completionWake === "always" &&
      task.completionDelivery?.state !== "disposed" &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "delivered" &&
      !task.completionDelivery?.withNextTurn
    );
  };

  type TaskAcknowledgement = Effect.Effect<void, OrchestratorMcpFailure>;
  type DeferAcknowledgement = (ack: TaskAcknowledgement) => void;
  const readTaskDetails = (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal: boolean | DeferAcknowledgement = false,
    acknowledgementOperation = "task-status-acknowledge",
  ): Effect.Effect<
    {
      readonly task: DelegateTaskDetails;
      readonly owesWake?: boolean;
    },
    OrchestratorMcpFailure
  > =>
    Effect.gen(function* () {
      yield* requireCapability(scope);
      const owned = yield* threadManagement
        .getOwnSubagentIds(scope.thread.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      const wanted = resolveTaskReference(owned, taskId);
      const parentProjection = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["runs", "subagents", "contextTransfers"], {
          runIds: wanted?.runId == null ? [] : [wanted.runId],
          subagentIds: wanted === undefined ? [] : [wanted.id],
          ...(wanted?.childThreadId == null
            ? {}
            : { incomingContextTransferSourceThreadId: wanted.childThreadId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const task = parentProjection.subagents.find((candidate) => candidate.id === wanted?.id);
      if (task === undefined || task.childThreadId === null) {
        const recent = owned.filter((candidate) => candidate.childThreadId !== null).slice(-5);
        const { subagents } = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["subagents"], {
            subagentIds: recent.map(({ id }) => id),
          })
          .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
        const names = new Map(subagents.map((entry) => [entry.id, subagentLabel(entry)] as const));
        const suggested = recent.map(({ id }) => {
          const name = names.get(id);
          return name === undefined ? taskReference(id) : `${taskReference(id)} (${name})`;
        });
        return yield* failure(
          "task_not_found",
          `Unknown or ambiguous task. Use a returned taskId, full id, or unique clientRequestId. ${
            suggested.length > 0
              ? `Available taskIds: ${suggested.join(", ")}.`
              : "No tasks in this thread."
          } Other chats: t3_thread_read(childThreadId).`,
        );
      }
      const childThreadId = task.childThreadId;
      const childControls = yield* threadManagement
        .getThreadRecords(
          childThreadId,
          [
            "runs",
            "messages",
            "contextTransfers",
            "subagents",
            "providerThreads",
            "runtimeRequests",
          ],
          { messageRoles: ["user"], pendingRuntimeRequestsOnly: true },
        )
        .pipe(
          Effect.flatMap((records) =>
            readWithLimitedRunsHeld(childThreadId, records, threadManagement.getThreadRecords),
          ),
          Effect.mapError(threadManagementFailure),
        );
      const childRun = delegatedTaskRun(childControls, task);
      const progress = delegatedTaskProgressForTask(
        childControls,
        task,
        Option.isSome(monitors) && monitors.value.hasOpenWork(task.childThreadId),
      );
      const taskResultRun = progress.resultRun;
      const taskWorkState = progress.state;
      // A restart cut the child's run and its continuation has not settled, or
      // the child started working again after this read.
      const heldForRestart =
        task.result === null &&
        taskWorkState === "result_available" &&
        (yield* threadManagement
          .delegatedTaskResultPending(task.childThreadId, task.id)
          .pipe(Effect.mapError(threadManagementFailure)));
      const pauseForTask = (recovery: typeof childControls.thread.limitRecovery) =>
        task.result === null &&
        recovery?.autoResume &&
        progress.runs.some((run) => run.id === recovery.runId)
          ? recovery.delegated
          : undefined;
      let usageLimitPause = pauseForTask(childControls.thread.limitRecovery);
      // A read can beat the terminal-run reaction. Reconcile before exposing a result.
      if (
        task.result === null &&
        taskWorkState === "result_available" &&
        !heldForRestart &&
        isOrchestrationV2WorkActive(task.status)
      ) {
        yield* threadManagement.recoverDelegatedTask(task.childThreadId);
        const refreshed = yield* threadManagement
          .getThreadRecords(task.childThreadId, [])
          .pipe(Effect.mapError(threadManagementFailure));
        usageLimitPause = pauseForTask(refreshed.thread.limitRecovery);
      }
      const eligibleTerminalRuns =
        usageLimitPause === undefined
          ? eligibleTerminalResultRuns(
              childControls,
              childRun,
              heldForRestart ? taskResultRun : undefined,
            )
          : [];
      const terminalRun = eligibleTerminalRuns[0];
      const workState =
        usageLimitPause !== undefined
          ? "paused"
          : task.result !== null
            ? "result_available"
            : heldForRestart
              ? "working"
              : taskWorkState;
      const runStatus = taskStatusForRun(taskResultRun ?? childRun);
      const status =
        usageLimitPause !== undefined
          ? "paused"
          : task.result === null && childRun?.status === "queued" && childRun.queueHeld === true
            ? "held"
            : task.result !== null
              ? taskStatusForRun(
                  task.status === "completed" ||
                    task.status === "failed" ||
                    task.status === "cancelled" ||
                    task.status === "interrupted"
                    ? { status: task.status }
                    : childRun,
                )
              : workState === "result_available"
                ? runStatus
                : runStatus === "queued" || runStatus === "starting"
                  ? runStatus
                  : "running";
      // The parent already holds a settled report. Only a missing result, a failure or
      // a later reply needs the child's text, which can be the whole output of a long run.
      const deriveReport =
        task.result === null && taskResultRun !== undefined && isTerminalTaskStatus(status);
      const readLaterReply =
        canExposeTaskRunResult(terminalRun) &&
        terminalRun.id !== childRun?.id &&
        !(deriveReport && terminalRun.id === taskResultRun?.id);
      const resultRunIds = new Set<RunId>();
      if (deriveReport) resultRunIds.add(taskResultRun.id);
      if (readLaterReply) resultRunIds.add(terminalRun.id);
      const failedRun = status === "failed" ? (taskResultRun ?? childRun) : undefined;
      if (failedRun !== undefined) resultRunIds.add(failedRun.id);
      const resultRecords =
        resultRunIds.size === 0
          ? { messages: [], turnItems: [] }
          : yield* threadManagement
              .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
                messageRoles: ["assistant"],
                messageRunIds: [...resultRunIds],
                turnItemRunIds: [...resultRunIds],
                turnItemTypes: ["assistant_message", "proposed_plan", "error"],
              })
              .pipe(Effect.mapError(threadManagementFailure));
      const childProjection = {
        ...childControls,
        messages: [...childControls.messages, ...resultRecords.messages],
        turnItems: resultRecords.turnItems,
      };
      const resultContext = { runs: progress.runs, messages: childControls.messages };
      // Only a result derived here, before the task settles, reads earlier runs' replies.
      const earlierRunIds = deriveReport
        ? delegatedTaskEarlierRuns(taskResultRun, resultContext).map((run) => run.id)
        : [];
      const earlierRecords =
        earlierRunIds.length === 0
          ? { messages: [], turnItems: [] }
          : yield* threadManagement
              .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
                messageRoles: ["assistant"],
                messageRunIds: earlierRunIds,
                turnItemRunIds: earlierRunIds,
                turnItemTypes: ["assistant_message", "proposed_plan"],
              })
              .pipe(Effect.mapError(threadManagementFailure));
      const derivedResult =
        task.result !== null
          ? task.result
          : taskResultRun !== undefined && isTerminalTaskStatus(status)
            ? delegatedTaskResult(
                {
                  messages: [...childProjection.messages, ...earlierRecords.messages],
                  turnItems: [...childProjection.turnItems, ...earlierRecords.turnItems],
                },
                taskResultRun,
                resultContext,
              ).text
            : null;
      const resultTransfers = parentProjection.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === task.childThreadId &&
          transfer.targetThreadId === scope.thread.threadId,
      );
      const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
        !canExposeTaskRunResult(run)
          ? null
          : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
            (run.id === childRun?.id
              ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
              : undefined) ??
            null);
      const resultTransfer = taskResultTransfer(parentProjection, childProjection, task) ?? null;
      const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
      const failureItem =
        status === "failed"
          ? resultRecords.turnItems.findLast(
              (item) =>
                item.type === "error" &&
                item.status === "failed" &&
                item.runId === (taskResultRun ?? childRun)?.id,
            )
          : undefined;
      const latestTerminalTransferId = resultTransferForRun(terminalRun)?.id;
      const pendingRuntimeRequests = childControls.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      // Settling a child above can close its cards. Read their status with their labels.
      const cards =
        pendingRuntimeRequests.length === 0
          ? { runtimeRequests: [], turnItems: [] }
          : yield* threadManagement
              .getThreadRecords(task.childThreadId, ["runtimeRequests", "turnItems"], {
                pendingRuntimeRequestsOnly: true,
                turnItemNodeIds: [
                  ...new Set(pendingRuntimeRequests.map((request) => request.nodeId)),
                ],
                turnItemTypes: ["user_input_request", "approval_request"],
              })
              .pipe(Effect.mapError(threadManagementFailure));
      const pendingRequests = pendingTaskRequests(
        cards,
        isTerminalTaskStatus(status) && progress.state === "result_available"
          ? { finishedRuns: progress.runs }
          : undefined,
      );
      // A summary derived here from this very run already carries its reply. A settled
      // summary may come from an earlier run, so a later turn's reply still shows.
      // If the latest post-initial run completed with no assistant reply (e.g. a silent wake
      // turn), look back through eligibleTerminalRuns (reusing monitor-progress and
      // restart-superseded exclusions) for the newest earlier post-initial run with text and
      // label which run it came from. If none exists, omit latestTerminalSummary beside an
      // existing summary rather than emitting EMPTY_CHILD_RESULT_TEXT.
      let latestTerminalText: string | null = null;
      if (readLaterReply) {
        let replyRun = terminalRun;
        const directTerminalResult = subagentResultForRun(childProjection, terminalRun);
        if (
          terminalRun.status === "completed" &&
          directTerminalResult.messageId === null &&
          directTerminalResult.turnItemId === null
        ) {
          const priorLaterRuns = eligibleTerminalRuns.filter(
            (candidate) =>
              candidate.id !== terminalRun.id &&
              candidate.id !== childRun?.id &&
              candidate.status === "completed" &&
              canExposeTaskRunResult(candidate) &&
              candidate.ordinal < terminalRun.ordinal &&
              (childRun === undefined || candidate.ordinal > childRun.ordinal),
          );
          if (priorLaterRuns.length > 0) {
            const priorLaterRecords = yield* threadManagement
              .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
                messageRoles: ["assistant"],
                messageRunIds: priorLaterRuns.map((run) => run.id),
                turnItemRunIds: priorLaterRuns.map((run) => run.id),
                turnItemTypes: ["assistant_message", "proposed_plan"],
              })
              .pipe(Effect.mapError(threadManagementFailure));
            for (const candidate of priorLaterRuns) {
              const candidateReply = subagentResultForRun(priorLaterRecords, candidate);
              if (candidateReply.messageId !== null || candidateReply.turnItemId !== null) {
                if (derivedResult !== null && candidateReply.text.trim() === derivedResult.trim()) {
                  break;
                }
                replyRun = candidate;
                latestTerminalText = candidateReply.text;
                break;
              }
            }
          }
          if (latestTerminalText === null && derivedResult === null) {
            latestTerminalText = directTerminalResult.text;
          }
        } else {
          latestTerminalText = directTerminalResult.text;
        }
        // A long follow-up has its own paged report, even after a silent wake.
        const followup = replyRun.delegatedTaskId;
        if (
          latestTerminalText !== null &&
          latestTerminalText !== derivedResult &&
          followup !== undefined &&
          followup !== task.id &&
          Buffer.byteLength(latestTerminalText) > MAX_SUMMARY_BYTES &&
          owned.some((entry) => entry.id === followup && entry.childThreadId === childThreadId)
        ) {
          latestTerminalText = `Read task_status({taskId:${encodeJsonText(taskReference(followup))}}).`;
        } else if (replyRun !== terminalRun) {
          latestTerminalText = `[From run #${replyRun.ordinal}; latest run #${terminalRun.ordinal} had no assistant reply]\n\n${latestTerminalText}`;
        }
      }
      const pendingChildRuns = hasPendingChildRuns(childProjection, childRun);
      const pendingQuestion = cards.runtimeRequests.some(
        (request) =>
          request.kind === "user_input" &&
          request.status === "pending" &&
          request.responseCapability.type === "live",
      );
      // Fields with no value are left out: every poll re-reads this result.
      const response = {
        ...(pendingRequests.length === 0 ? {} : { pendingRequests }),
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: childRun?.id ?? null,
        status,
        workState,
        ...(task.result === null && progress.waitingForInternet
          ? { notice: WAITING_FOR_INTERNET }
          : {}),
        ...(usageLimitPause === undefined ? {} : { usageLimitPause }),
        ...(pendingChildRuns ? { hasPendingChildRuns: true as const } : {}),
        providerInstanceId: task.providerInstanceId,
        ...(task.model === null ? {} : { model: task.model }),
        ...(derivedResult === null ? {} : { summary: derivedResult }),
        // Computed once at finish from the app's records, so the lead need not redo checks.
        ...(task.seen === undefined ? {} : { seen: task.seen }),
        ...(failureItem?.type === "error" ? { failure: failureItem.failure } : {}),
        // Where the child's commits are, once its own worktree exists.
        ...(childControls.thread.worktreePath !== null &&
        childControls.thread.worktreePath !== parentProjection.thread.worktreePath
          ? {
              worktree: {
                path: childControls.thread.worktreePath,
                branch: childControls.thread.branch,
              },
            }
          : {}),
        ...(resultTransfer === null ? {} : { resultContextTransferId: resultTransfer.id }),
        // The long ids are left out where they repeat another field.
        ...(terminalRun !== undefined && terminalRun.id !== childRun?.id
          ? { latestTerminalRunId: terminalRun.id }
          : {}),
        ...(terminalStatus !== null && isTerminalTaskStatus(terminalStatus)
          ? { latestTerminalStatus: terminalStatus }
          : {}),
        ...(latestTerminalText === null ||
        latestTerminalText === derivedResult ||
        // The summary leads with this reply, in front of the earlier report.
        derivedResult?.startsWith(`${latestTerminalText}${EARLIER_REPLY_SEPARATOR}`) === true
          ? {}
          : { latestTerminalSummary: latestTerminalText }),
        ...(latestTerminalTransferId !== undefined &&
        latestTerminalTransferId !== resultTransfer?.id
          ? { latestTerminalResultContextTransferId: latestTerminalTransferId }
          : {}),
        ...(pendingQuestion ? { hasPendingQuestion: true as const } : {}),
        ...(waitTimedOut ? { waitTimedOut: true as const } : {}),
      } satisfies DelegateTaskDetails;
      if (
        acknowledgeTerminal &&
        isTerminalTaskStatus(status) &&
        task.completionDelivery?.state !== "acknowledged" &&
        task.completionDelivery?.state !== "disposed"
      ) {
        // Only a live turn of the calling provider reads the result.
        const { runs: activeRuns } = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["runs"], { activeRunsOnly: true })
          .pipe(Effect.mapError(threadManagementFailure));
        const observingRun = ThreadManagementService.latestActiveRun({
          runs: activeRuns.filter(
            (run) => run.providerInstanceId === scope.thread.providerInstanceId,
          ),
        });
        const observedTaskId = task.id;
        const observedByRunId = observingRun?.id ?? null;
        const acknowledge = Effect.gen(function* () {
          const acknowledgementRequestKey = yield* requestKey(undefined);
          yield* threadManagement
            .dispatch({
              type: "delegated_task.completion-delivery.acknowledge",
              commandId: stableCommandId({
                scope,
                requestKey: acknowledgementRequestKey,
                operation: acknowledgementOperation,
              }),
              parentThreadId: scope.thread.threadId,
              taskId: observedTaskId,
              observedByRunId,
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to acknowledge delegated task ${observedTaskId}: ${errorMessage(error)}`,
                ),
              ),
            );
        });
        if (acknowledgeTerminal === true) yield* acknowledge;
        else acknowledgeTerminal(acknowledge);
      }
      return {
        task: response,
        owesWake: taskOwesCompletionWake(task, parentProjection),
      };
    });

  /** Resolves a subagent's target on this computer; `model: "auto"` asks the router first. */
  const resolveAutoOr = <A, R>(
    input: OrchestratorMcpDelegateTaskInput,
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    providers: ReadonlyArray<ServerProvider>,
    resolve: (
      target: OrchestratorMcpTarget | undefined,
      providers: ReadonlyArray<ServerProvider>,
      why: AutoModelWhy | undefined,
    ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
    without?: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      return yield* AutoModel.resolveSubagentTarget(
        Option.getOrUndefined(modelRouting),
        {
          target: input.target,
          task: input.task,
          role: input.role,
          imageCount: AutoModel.imagePathCount(input.attachmentPaths),
          hearing: hearingNeeded({
            task: input.task,
            role: input.role,
            attachments: input.attachmentPaths,
          }),
          inheritedInstanceId: parent.thread.modelSelection.instanceId,
          providers,
          currentProviders: loadProviders,
          settings: yield* serverSettings.getSettings.pipe(
            Effect.mapError(() =>
              failure("orchestration_error", "Unable to read server settings."),
            ),
          ),
          projectId: parent.thread.projectId,
          orchestrationCapableInstanceIds: yield* loadOrchestrationCapableInstanceIds(),
          parentThreadId: parent.thread.id,
          parentModel: parent.thread.modelSelection.model,
          repositoryPath: input.repositoryPath,
          without,
        },
        (target, why, current) => resolve(target, current ?? providers, why),
      );
    });

  /** What Auto would pick for a subagent of this caller. Only a look: nothing is remembered. */
  const previewAuto = (
    callerScope: McpInvocationScope,
    brief: Pick<
      OrchestratorMcpDelegateTaskInput,
      "task" | "role" | "attachmentPaths" | "repositoryPath"
    >,
    without?: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      if (callerScope.thread === undefined || Option.isNone(modelRouting)) return undefined;
      const parent = yield* loadRecords(callerScope.thread.threadId, []);
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      return yield* AutoModel.withinRouterDeadline(
        AutoModel.suggestModel(modelRouting.value, {
          prompt: brief.task,
          sessionKind: "subagent",
          taskKind: AutoModel.taskKindForRole(brief.role),
          imageCount: AutoModel.imagePathCount(brief.attachmentPaths),
          hearing: hearingNeeded({
            task: brief.task,
            role: brief.role,
            attachments: brief.attachmentPaths,
          }),
          providers: yield* loadProviders,
          settings,
          projectId: parent.thread.projectId,
          orchestrationCapableInstanceIds: yield* loadOrchestrationCapableInstanceIds(),
          parentThreadId: parent.thread.id,
          parentModel: parent.thread.modelSelection.model,
          repositoryPath: brief.repositoryPath,
          without,
          preview: true,
        }),
        AutoModel.SUBAGENT_DEADLINE,
      );
    });

  /**
   * The models each Auto council member leaves to the others: every named one, and for a second
   * or third Auto member the ones the router would put ahead. Otherwise they would all be one
   * model and the council one view.
   */
  const councilAutoWithout = (
    callerScope: McpInvocationScope,
    task: string,
    members: OrchestratorMcpCouncilInput["members"],
  ) =>
    Effect.gen(function* () {
      const autos = members.filter(AutoModel.asksForAuto).length;
      const named = members.flatMap((member) =>
        AutoModel.asksForAuto(member) ? [] : [member.model],
      );
      const ranked: string[] = [];
      if (autos > 1) {
        const suggestion = yield* previewAuto(callerScope, { task }, new Set(named));
        ranked.push(
          ...new Set(
            [
              ...(suggestion?.routes ?? []).slice(0, 1),
              ...(suggestion?.why?.runnerUps ?? []),
              ...(suggestion?.routes ?? []).slice(1),
            ].map((route) => route.model),
          ),
        );
      }
      let earlier = 0;
      return members.map((member) =>
        AutoModel.asksForAuto(member)
          ? new Set([...named, ...ranked.slice(0, earlier++)])
          : undefined,
      );
    });

  /**
   * What a created chat starts on. `model: "auto"` picks as a new chat of the user's would, from
   * its first message; nothing else about the target changes.
   */
  const resolveNewChatTarget = (input: {
    readonly projectId: ProjectId;
    /** Set where the chat takes its project's defaults rather than the caller's. */
    readonly project: Parameters<typeof projectDefaultModelSelection>[0] | undefined;
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined;
    readonly prompt: string | undefined;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
  }) =>
    Effect.gen(function* () {
      const { projectId, project, parent, prompt, providers } = input;
      const auto = AutoModel.asksForAuto(input.target);
      const defaultSelection =
        project !== undefined &&
        input.target?.providerInstanceId === undefined &&
        input.target?.driverKind === undefined
          ? yield* projectDefaultModelSelection(project, providers).pipe(
              // Auto needs no default to start from.
              Effect.catch((error) => (auto ? Effect.succeed(undefined) : Effect.fail(error))),
            )
          : parent?.thread.modelSelection;
      const resolve = (
        target: OrchestratorMcpTarget | undefined,
        why?: AutoModelWhy,
        current = providers,
      ) =>
        resolveTargetRechecking({
          projectId,
          defaultSelection,
          target,
          providers: current,
          routed: why !== undefined,
        }).pipe(
          Effect.map((resolved) =>
            why === undefined
              ? resolved
              : {
                  ...resolved,
                  autoModel: AutoModel.autoPickRecord(resolved.modelSelection, why),
                },
          ),
        );
      if (!auto) return yield* resolve(input.target);
      if (prompt === undefined)
        return yield* failure(
          "invalid_request",
          `"${AutoModel.AUTO_MODEL}" picks a model from the first message. Add a prompt, or name a model.`,
        );
      return yield* AutoModel.resolveSubagentTarget(
        Option.getOrUndefined(modelRouting),
        {
          target: input.target,
          task: prompt,
          sessionKind: "main_chat",
          imageCount: 0,
          inheritedInstanceId: defaultSelection?.instanceId,
          providers,
          currentProviders: loadProviders,
          settings: yield* serverSettings.getSettings.pipe(
            Effect.mapError(() =>
              failure("orchestration_error", "Unable to read server settings."),
            ),
          ),
          projectId,
          orchestrationCapableInstanceIds: yield* loadOrchestrationCapableInstanceIds(),
        },
        resolve,
      );
    });

  /** `tasks`: at least the lead's subagents that failed within `RECENT_QUOTA_FAILURE`. */
  const refuseRecentDelegatedQuotaFailure = Effect.fnUntraced(function* (
    tasks: ReadonlyArray<OrchestrationV2Subagent>,
    selection: ModelSelection,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const task of tasks) {
      if (
        task.origin !== "app_owned" ||
        task.remote !== undefined ||
        task.providerInstanceId !== selection.instanceId ||
        task.status !== "failed" ||
        task.childThreadId == null ||
        task.completedAt == null ||
        now - DateTime.toEpochMillis(task.completedAt) >= Duration.toMillis(RECENT_QUOTA_FAILURE)
      )
        continue;
      const child = yield* threadManagement
        .getThreadRecords(task.childThreadId, ["runs", "messages", "contextTransfers"], {
          messageRoles: ["user"],
        })
        .pipe(Effect.option);
      if (Option.isNone(child)) continue;
      const run = delegatedTaskRun(child.value, task);
      if (
        run?.status !== "failed" ||
        run.providerInstanceId !== selection.instanceId ||
        run.completedAt == null ||
        DateTime.toEpochMillis(run.completedAt) -
          DateTime.toEpochMillis(run.startedAt ?? run.requestedAt) >
          20_000
      )
        continue;
      const result = yield* threadManagement
        .getThreadRecords(task.childThreadId, ["turnItems"], {
          turnItemRunId: run.id,
          turnItemTypes: ["assistant_message", "error"],
        })
        .pipe(Effect.option);
      if (Option.isNone(result)) continue;
      const items = result.value.turnItems.filter((item) => item.runId === run.id);
      if (items.some((item) => item.type === "assistant_message" && item.text.trim())) continue;
      const error = items.findLast((item) => item.type === "error" && item.status === "failed");
      if (error?.type !== "error" || error.failure.class !== "usage_limit") continue;
      if (error.failure.usageLimitScope === "model" && run.modelSelection.model !== selection.model)
        continue;
      const resetAt = error.failure.resetAt;
      if (resetAt != null && Date.parse(resetAt) <= now) continue;
      return yield* failure(
        "account_unavailable",
        `Provider account ${selection.instanceId} is out of usage${resetAt == null ? "." : ` until ${resetAt}.`} Choose another provider instance.`,
      );
    }
  });

  const readTask = (...args: Parameters<typeof readTaskDetails>) =>
    readTaskDetails(...args).pipe(Effect.map(({ task }) => task));

  // Re-read the task only when an event on the parent or child thread can
  // change its status, instead of polling the projections every 50 ms.
  const taskReady = (task: DelegateTaskDetails) =>
    task.hasPendingQuestion || isTerminalTaskStatus(task.status);
  const taskFingerprint = ({ notice, ...task }: DelegateTaskDetails) =>
    JSON.stringify(notice === WAITING_FOR_INTERNET ? { ...task, notice } : task);

  // A task paused on a usage limit goes on by itself at the reset, often hours away: a wait
  // for its result ends there, and its completion wakes the caller.
  const waitOver = (task: DelegateTaskDetails) => taskReady(task) || task.status === "paused";

  const waitForTask = (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    timeoutMs: number,
    read = readTask(scope, taskId, false, true),
    changed = (_initial: DelegateTaskDetails, latest: DelegateTaskDetails) => waitOver(latest),
    remote = false,
  ) =>
    Effect.gen(function* () {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // Sequences are global, so one cursor taken before the first read
      // replays anything either thread records after it.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* read;
      if (changed(initial, initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      return yield* Stream.mergeAll(
        TASK_WAKE_EVENTS.filter(({ thread }) => !remote || thread === "parent").map(
          ({ thread, eventType }) =>
            threadManagement
              .streamStoredEventsFrom({
                threadId: thread === "parent" ? scope.thread.threadId : initial.childThreadId,
                afterSequence,
                eventType,
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    thread === "child" ||
                    event.type !== "subagent.updated" ||
                    event.payload.id === initial.taskId,
                ),
              ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => read),
        Stream.filter((result) => changed(initial, result)),
        Stream.runHead,
      );
    }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten));

  /**
   * The modes a task's runs execute at: its own, or for a task bound to a
   * thread, also that thread's modes as they are now, since its runs are
   * messages to that thread.
   */
  const scheduledTaskRunModes = (task: ScheduledTask) =>
    Effect.gen(function* () {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    });

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = (
    scope: McpInvocationScope,
    caller: {
      readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
      readonly limits: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      };
    },
    task: ScheduledTask,
  ) =>
    Effect.gen(function* () {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      // The setup note reflects whether this caller may run the saved task.
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    caller?: Pick<OrchestrationV2ThreadShell, "id" | "threadLink" | "threadLinks" | "lineage">,
    options?: { readonly refuseLinkedPeerWrite?: boolean },
  ): Effect.Effect<ScheduledTask, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      const { tasks } = yield* scheduledTasks
        .list()
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
          ),
        );
      const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
      if (task !== undefined && options?.refuseLinkedPeerWrite === true) {
        yield* refuseLinkedPeerTask(threadManagement, caller, task.threadId);
      }
      yield* refuseScheduledTaskOutsideTree(threadManagement, caller, task?.threadId ?? null);
      if (task === undefined) {
        return yield* failure("task_not_found", "No such schedule. Use list_scheduled_tasks.");
      }
      for (const modes of yield* scheduledTaskRunModes(task)) {
        yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
        yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
      }
      return task;
    });

  const upgradeTaskWake = (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    key: string,
    operation = "delegate-task-wake-policy",
  ) =>
    threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: key,
          operation,
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        // The tool result still returns after a timeout or question, so failures
        // stay warnings. Keep the two shapes apart: a rejected receipt
        // means this exact command id already failed (a replay of a
        // no-op upgrade), while anything else is a fresh dispatch fault.
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );

  const completionWatchStore = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadCompletionWatchStore),
  );
  const updateWatches = completionWatchStore?.update ?? (() => Effect.void);
  const watchedThreadCompletions = new Set<string>();
  const startCompletionWatch = (watch: ThreadCompletionWatch) =>
    Effect.gen(function* () {
      const key = completionWatchKey(watch);
      if (watchedThreadCompletions.has(key)) return;
      watchedThreadCompletions.add(key);
      const commandId = CommandId.make(`command:mcp:thread-wait-completed:${key}`);
      const messageId = MessageId.make(`message:mcp:thread-wait-completed:${key}`);
      const queuedCommandId = CommandId.make(`${commandId}:queued`);
      const deliver = Effect.gen(function* () {
        // Dispatch can commit before the watch is removed from disk.
        for (const id of [commandId, queuedCommandId])
          if (yield* threadManagement.hasReceipt(id, { acceptedOnly: true })) return;
        const target = { projectId: watch.projectId, threadId: watch.threadId, runId: watch.runId };
        let result: ThreadManagementService.ThreadManagementWaitResult | null;
        do {
          result = yield* threadManagement
            .waitForThread({
              ...target,
              timeoutMs: MAX_WAIT_TIMEOUT_MS,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementRunNotFoundError: () => Effect.succeed(null),
                ThreadManagementThreadNotFoundError: () => Effect.succeed(null),
              }),
            );
        } while (result?.timedOut);
        if (result !== null && result.run === null) return;
        const caller = yield* threadManagement.getThreadShell(watch.callerThreadId);
        if (caller === null || caller.deletedAt !== null || caller.archivedAt !== null) return;
        if (!(yield* mayStillRead(threadManagement, caller, target.threadId))) return;
        if (
          Option.isSome(fileSystem) &&
          caller.worktreePath !== null &&
          isLeadManagedTask(caller) &&
          !(yield* fileSystem.value
            .exists(caller.worktreePath)
            .pipe(Effect.orElseSucceed(() => true)))
        )
          return;
        const send = (id: CommandId, mode: "auto" | "queue") =>
          threadManagement.sendToThread({
            projectId: caller.projectId,
            threadId: caller.id,
            commandId: id,
            messageId,
            text:
              result?.run == null
                ? `Thread ${watch.threadId} is gone, so it won't finish.`
                : `Thread ${watch.threadId} ${runOutcome(result.run)}. Read it with t3_thread_read.`,
            attachments: [],
            mode,
            createdBy: "system",
            creationSource: "mcp",
          });
        yield* send(commandId, "auto").pipe(
          Effect.catchTags({
            OrchestratorCommandPreviouslyRejectedError: () => send(queuedCommandId, "queue"),
          }),
        );
      });
      const forget = updateWatches((watches) =>
        watches.filter((entry) => completionWatchKey(entry) !== key),
      );
      yield* deliver.pipe(
        Effect.andThen(forget),
        Effect.tapError(() =>
          Effect.logWarning("orchestrator-mcp.thread-wait.wake-failed", {
            threadId: watch.threadId,
          }),
        ),
        // Refused both ways it stays refused; anything else can still go through.
        Effect.catchTags({ OrchestratorCommandPreviouslyRejectedError: () => forget }),
        Effect.retry(
          Schedule.min([Schedule.exponential("5 seconds"), Schedule.spaced("5 minutes")]),
        ),
        Effect.ensuring(Effect.sync(() => watchedThreadCompletions.delete(key))),
        Effect.interruptible,
        Effect.forkIn(layerScope),
      );
    }).pipe(Effect.uninterruptible);

  if (completionWatchStore) {
    yield* completionWatchStore.load.pipe(
      Effect.tapError(() => Effect.logWarning("Could not load thread completion watches.")),
      Effect.retry(Schedule.spaced("5 seconds")),
      Effect.flatMap((watches) => Effect.forEach(watches, startCompletionWatch, { discard: true })),
      Effect.forkIn(layerScope),
    );
  }

  const wakeAfterThread = (watch: ThreadCompletionWatch) =>
    updateWatches((watches) =>
      watches.some((entry) => completionWatchKey(entry) === completionWatchKey(watch))
        ? watches
        : [...watches, watch],
    ).pipe(
      Effect.mapError(() =>
        failure("orchestration_error", "Could not save the thread completion watch."),
      ),
      Effect.andThen(startCompletionWatch(watch)),
      Effect.uninterruptible,
    );

  const modelUpdates = makeThreadModelUpdates({
    threads: threadManagement,
    validate: (thread, target) =>
      Effect.gen(function* () {
        // Pin the destination exactly. An edit never searches for a sibling account,
        // guesses a model from another provider, or allows a custom id on an empty list.
        const before = thread.modelSelection;
        const instanceId = target.providerInstanceId ?? before.instanceId;
        const model = target.model ?? before.model;
        if (instanceId !== before.instanceId && !target.model)
          return yield* failure("invalid_request", "Name the exact model when changing provider.");
        const providers = yield* loadProviders;
        const provider = providers.find((row) => row.instanceId === instanceId);
        if (!provider)
          return yield* failure(
            "provider_unavailable",
            `No provider "${instanceId}" on that computer. Use one of: ${providers
              .flatMap((row) => (row.enabled ? [row.instanceId] : []))
              .join(", ")}.`,
          );
        if (target.driverKind !== undefined && provider.driver !== target.driverKind)
          return yield* failure(
            "invalid_request",
            "The driver does not match the selected provider instance.",
          );
        const advertised = provider.models.find((entry) => entry.slug === model);
        if (!advertised || advertised.unavailableReason)
          return yield* failure(
            "model_unavailable",
            `Provider ${instanceId} has no model ${model}. Use an exact pair from orchestrator_capabilities.`,
          );
        const same = before.instanceId === instanceId && before.model === model;
        const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(unavailable));
        const reason = accountRefusal(provider, model, {
          now: yield* Clock.currentTimeMillis,
          supportsOrchestrationV2: (yield* loadOrchestrationCapableInstanceIds()).has(instanceId),
          acceptsModel: accountAcceptsModel(settings, thread.projectId),
          providers,
          userNamedAccount: target.userNamedAccount === true || same,
          userNamedModel: target.userNamedModel === true || same,
          superseded:
            !same && supersededFor(providers).has(modelRankingSelectionKey({ instanceId, model })),
        });
        if (reason) return yield* failure("model_unavailable", reason);
        const descriptors = advertised.capabilities?.optionDescriptors ?? [];
        const changes = target.options ?? [];
        const keep = same
          ? (before.options ?? []).filter(
              (option) => !changes.some((change) => option.id === change.id),
            )
          : carriedModelOptions(before.options ?? [], changes, descriptors);
        const options = [...keep, ...changes];
        const invalid = invalidOptionSelections(options, descriptors);
        if (invalid.length) return yield* failure("invalid_request", invalid.join(" "));
        const modelSelection = { instanceId, model, ...(options.length ? { options } : {}) };
        return {
          modelSelection,
          description: modelEditDescription(
            before,
            modelSelection,
            advertised,
            provider.displayName || provider.instanceId,
          ),
        };
      }),
  });

  const keyScope = makeChatKeyScope(
    threadManagement,
    projects,
    secretRequests.projectCommands,
    (thread) =>
      callerThreadAccess(threadManagement, thread).pipe(
        Effect.map((access) => (access.restricted ? ("shared" as const) : ("clear" as const))),
      ),
  );
  const repeatTaskChecks = makeRepeatChecks();
  const service = {
    setThreadModel: modelUpdates.update,
    keyCaller: keyScope.caller,
    connectRequests: (scope, keyId) =>
      scope.thread === undefined
        ? Effect.succeed({ mine: [], asked: [] })
        : secretRequests
            .connectRequests(scope.thread.threadId, keyId)
            .pipe(Effect.mapError((error) => failure("orchestration_error", error.message))),
    scheduleTask: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const projectId = yield* resolveProjectTarget(parent, input.projectId);
        // Binding means "wake this thread", which only a thread caller in that project has.
        const bindToCurrentThread =
          input.bindToCurrentThread ??
          (parent !== undefined && parent.thread.projectId === projectId);
        const access = yield* callerThreadAccess(threadManagement, parent?.thread);
        if (access.restricted) {
          if (input.schedule.type === "webhook") {
            return yield* failure("capability_denied", LINKED_WEBHOOK_DENIED);
          }
          if (!bindToCurrentThread || parent?.thread.projectId !== projectId) {
            return yield* failure("capability_denied", LINKED_SCHEDULED_TASK_DENIED);
          }
        }
        yield* assertLiveCallerForOtherProject(scope, parent, projectId);
        const project = yield* requireProject(projectId);
        if (
          bindToCurrentThread &&
          (parent === undefined || parent.thread.projectId !== projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a SSHCode thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        const inherited =
          parent?.thread.modelSelection ?? (yield* projectDefaultModelSelection(project));
        const descriptors = inherited.options?.length
          ? (yield* loadProviders)
              .find((p) => p.instanceId === inherited.instanceId)
              ?.models.find((m) => m.slug === inherited.model)?.capabilities?.optionDescriptors
          : undefined;
        const options = agentTargetOptions(descriptors, undefined, inherited.options);
        const modelSelection = {
          instanceId: inherited.instanceId,
          model: inherited.model,
          ...(options && { options }),
        };
        const title =
          input.title ?? (titleFromText(input.prompt.split("\n", 1)[0]!, 80) || "Scheduled task");
        const upsertInput: ScheduledTaskUpsertInput = {
          title,
          prompt: input.prompt,
          enabled: input.enabled ?? true,
          schedule: input.schedule,
          projectId,
          threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
          workspaceStrategy: scheduledTaskWorkspaceStrategy(bindToCurrentThread),
          modelSelection,
          runtimeMode: limits.runtimeMode,
          interactionMode: limits.interactionMode,
          createdBy: "agent",
          creationSource: "mcp",
          // Provider sessions change on restart. The calling chat survives, even for
          // a schedule that will run in another chat. External clients keep their own scope.
          ...(input.clientRequestId === undefined
            ? {}
            : {
                commandId: stableCommandId({
                  scope:
                    parent === undefined
                      ? scope
                      : { ...scope, requestNamespace: `thread:${parent.thread.id}` },
                  requestKey: input.clientRequestId,
                  operation: "schedule-task",
                }),
              }),
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not schedule task: ${error.message}`),
            ),
          );
        // A used key replays its first task, even when two creates arrive together.
        if (input.clientRequestId !== undefined && task.prompt !== input.prompt)
          return yield* failure(
            "invalid_request",
            `clientRequestId already scheduled ${task.id} with another prompt, so nothing was scheduled. Use a new one.`,
          );
        if (
          input.clientRequestId !== undefined &&
          (task.projectId !== projectId ||
            task.threadId !== upsertInput.threadId ||
            task.enabled !== upsertInput.enabled ||
            task.title !== title ||
            !matchesTrigger(task.schedule, input.schedule))
        )
          return yield* failure(
            "invalid_request",
            `clientRequestId already used. Edit ${task.id} or use a new key.`,
          );
        return yield* summarizeScheduledTask(scope, { parent, limits }, task);
      }),
    listScheduledTaskRuns: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const task = yield* loadScheduledTask(input.id, limits, parent?.thread);
        yield* assertLiveCallerForOtherProject(scope, parent, task.projectId);
        return yield* scheduledTasks
          .listRuns(input)
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      }),
    previewScheduledTaskWebhook: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const task = yield* loadScheduledTask(input.id, limits, parent?.thread);
        yield* assertLiveCallerForOtherProject(scope, parent, task.projectId);
        return yield* scheduledTasks
          .previewWebhook(input)
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      }),
    listScheduledTasks: (scope, input) =>
      Effect.gen(function* () {
        const { parent } = yield* loadCaller(scope);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        const matching = tasks.filter(
          (task) =>
            (projectId === undefined || task.projectId === projectId) &&
            (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
        );
        const access = yield* callerThreadAccess(threadManagement, parent?.thread);
        const allowedIds =
          access.restricted && matching.length > 0
            ? yield* allowedThreadIdsForCaller(threadManagement, access, parent?.thread, {
                includeLocalLinkPeers: false,
              })
            : null;
        const visible =
          allowedIds === null
            ? matching
            : matching.filter((task) => task.threadId !== null && allowedIds.has(task.threadId));
        const now = yield* DateTime.now;
        const shown =
          input.finished === true || input.scheduledTaskId !== undefined
            ? visible
            : visible.filter((task) => !isLongFinished(task, now));
        const left = visible.length - shown.length;
        // Summaries never expose the bearer URL.
        return {
          ...(left === 0
            ? {}
            : { note: `${left} older finished one-time tasks left out; finished=true adds them.` }),
          tasks: shown.map((task) =>
            scheduledTaskSummary(
              task,
              false,
              input.scheduledTaskId === undefined ? "list" : "detail",
            ),
          ),
        };
      }),
    updateScheduledTask: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits, parent?.thread, {
          refuseLinkedPeerWrite: true,
        });
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (input.projectId !== undefined && input.projectId !== existing.projectId)
          return yield* failure(
            "invalid_request",
            "A scheduled task can't change projects. Create one there.",
          );
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a SSHCode thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        if (threadId === null) {
          yield* refuseScheduledTaskOutsideTree(threadManagement, parent?.thread, null);
        }
        if (input.schedule?.type === "webhook") {
          yield* refuseRestrictedCaller(threadManagement, parent?.thread, LINKED_WEBHOOK_DENIED);
        }
        // Only a binding change should reset where runs execute; edits keep saved checkout choices.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : scheduledTaskWorkspaceStrategy(threadId !== null);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: input.title ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          workspaceStrategy,
          modelSelection: existing.modelSelection,
          ...(existing.accountPinned === true ? { accountPinned: true } : {}),
          ...(existing.autoModel === true ? { autoModel: true } : {}),
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource:
            existing.creationSource === "workflows" ? "server" : existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      }),
    deleteScheduledTask: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits, parent?.thread, {
          refuseLinkedPeerWrite: true,
        });
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      }),
    askUser: (scope, input) =>
      Effect.gen(function* () {
        // The card is shown in, and answered from, the caller's own thread.
        const threadScope = yield* requireThreadCaller(scope, "ask_user");
        if (input.questions.some((_, index) => !userInputWhenIsValid(input.questions, index))) {
          return yield* failure(
            "invalid_request",
            "when must be an option label of an earlier question.",
          );
        }
        const threadId = threadScope.thread.threadId;
        const key = yield* requestKey(input.clientRequestId);
        const legacyId = RuntimeRequestId.make(
          `runtime-request:ask-user:${encodeRequestPart(threadId)}:${encodeRequestPart(key)}`,
        );
        const parent = yield* threadManagement
          .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
            activeRunsOnly: true,
            runtimeRequestId: legacyId,
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const run = ThreadManagementService.latestActiveRun(parent);
        if (
          run === undefined ||
          run.rootNodeId === null ||
          run.providerInstanceId !== threadScope.thread.providerInstanceId
        ) {
          return yield* failure("parent_not_active", TURN_ENDED);
        }
        // A lead copies this id into its answer. Keep an existing card's identity across an
        // upgrade, including when its original accepted ask is retried after resolution.
        const requestId =
          parent.runtimeRequests.find((request) => request.id === legacyId)?.id ??
          RuntimeRequestId.make(
            `q${Hex.encode(yield* crypto.digest("SHA-256", new TextEncoder().encode(legacyId)).pipe(Effect.orDie)).slice(0, 24)}`,
          );
        const turnItemId = TurnItemId.make(
          `turn-item:ask-user:${encodeRequestPart(threadId)}:${encodeRequestPart(key)}`,
        );
        const asked = (resolved: boolean) => ({
          status: "asked" as const,
          requestId,
          note: resolved
            ? "The user already answered or closed this card."
            : "Card sent. Keep working. Replies arrive as messages, even mid-turn. Recommendations apply after 10 min unless any question is important or the card is over 70 min old at restart.",
        });
        // The card itself tells a retry: after a restart the same key makes another command.
        if (input.clientRequestId !== undefined) {
          const earlier = yield* threadManagement
            .getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
              runtimeRequestId: requestId,
              turnItemIds: [turnItemId],
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const request = earlier.runtimeRequests.find(({ id }) => id === requestId);
          if (request !== undefined) {
            const card = earlier.turnItems.find(({ id }) => id === turnItemId);
            if (
              card?.type === "user_input_request" &&
              !matchesQuestionCard(
                card.questions,
                input.questions,
                Option.getOrUndefined(pathService),
              )
            )
              return yield* failure(
                "invalid_request",
                `clientRequestId already used for ${requestId}. Use a new key for a different card.`,
              );
            return asked(request.status !== "pending");
          }
        }
        // Pictures are copied into the chat before the card exists, so it never shows a broken one.
        const imagePaths = input.questions.flatMap((question) => [
          ...(question.image === undefined ? [] : [question.image]),
          ...(question.options ?? []).flatMap((option) =>
            option.image === undefined ? [] : [option.image],
          ),
        ]);
        const storedImages =
          imagePaths.length === 0
            ? []
            : yield* Effect.gen(function* () {
                const restricted = (yield* callerThreadAccess(threadManagement, parent.thread))
                  .restricted;
                const projectRoot = requireProject(parent.thread.projectId).pipe(
                  Effect.map((project): string | null => project.workspaceRoot),
                );
                const workspaceRoot =
                  parent.thread.worktreePath ??
                  (yield* !restricted
                    ? projectRoot.pipe(Effect.orElseSucceed(() => null))
                    : projectRoot);
                return yield* localFiles
                  .storeQuestionImages({
                    threadId,
                    key: requestId,
                    paths: imagePaths,
                    workspaceRoot,
                    shared: restricted,
                    attachmentAccess: callerAttachmentAccess(threadManagement, parent.thread),
                  })
                  .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
              });
        let nextImage = 0;
        const takeImage = (path: string | undefined) =>
          path === undefined ? {} : { image: storedImages[nextImage++]! };
        const baseQuestions = input.questions.map((question, index) => ({
          id: `q${index + 1}`,
          header: question.header ?? "Question",
          question: question.question,
          ...takeImage(question.image),
          options: (question.options ?? []).map((option) => ({
            label: option.label,
            description: option.description ?? option.label,
            ...takeImage(option.image),
          })),
          ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
          ...(question.important === true ? { waitsForUser: true } : {}),
          allowCustomAnswer: true,
        }));
        const hasConditional = input.questions.some((question) => question.when !== undefined);
        const conditionalQuestions = hasConditional
          ? baseQuestions.map((question, index) => {
              const when = input.questions[index]?.when;
              return when === undefined ? question : { ...question, when };
            })
          : undefined;
        const questions = hasConditional
          ? baseQuestions.filter((_, index) => input.questions[index]?.when === undefined)
          : baseQuestions;
        yield* threadManagement
          .dispatch({
            type: "user_question.ask",
            commandId: stableCommandId({ scope, requestKey: key, operation: "ask-user" }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            requestId,
            turnItemId,
            questions,
            ...(conditionalQuestions === undefined ? {} : { conditionalQuestions }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not show the question: ${errorMessage(error)}`),
            ),
          );
        return asked(false);
      }).pipe((ask) =>
        // A concurrent retry must compare against the card the first call actually sent.
        input.clientRequestId === undefined
          ? ask
          : questionLock.withLock(
              JSON.stringify([scope.thread?.threadId, input.clientRequestId]),
              ask,
            ),
      ),
    requestSecret: (scope, input) =>
      Effect.gen(function* () {
        // The card is shown in, and answered from, the caller's own thread.
        const { scope: threadScope, parent } = yield* loadActiveCaller(scope, "request_secret");
        const threadId = threadScope.thread.threadId;
        const run = ThreadManagementService.latestActiveRun(parent);
        if (
          run === undefined ||
          run.rootNodeId === null ||
          run.providerInstanceId !== threadScope.thread.providerInstanceId
        ) {
          return yield* failure("parent_not_active", TURN_ENDED);
        }
        const key = yield* requestKey(input.clientRequestId);
        const nodeId = run.rootNodeId;
        const turnItemId = secretCardId(threadId, key, input.apiKey !== undefined);
        const delivery = input.delivery ?? "file";
        const collect = (card: SecretCard) =>
          secretRequests.collect({ threadId, turnItemId: card.id, delivery });
        const asked = {
          label: cardText(input.label, 160) || "Secret",
          ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
          ...(input.apiKey === undefined && input.fields !== undefined
            ? {
                fields: input.fields.map(({ label, placeholder }) => ({
                  label: cardText(label, 160) || "Secret",
                  ...(placeholder === undefined ? {} : { placeholder: cardText(placeholder, 160) }),
                })),
              }
            : {}),
        };
        // One request at a time, so two calls for one secret cannot both find no card.
        const { card, saved, earlier } = yield* Effect.gen(function* () {
          const records = yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
          const cards = records.turnItems.filter((item) => item.type === "secret_request");
          const own = cards.find((item) => item.id === turnItemId);
          // The newest card for the same secret speaks for it: an older answer may be the wrong
          // one it was asked again to replace.
          const same =
            own ??
            (input.askAgain === true
              ? undefined
              : cards.findLast((item) => sameSecretCard(item, asked)));
          const reply = { card: same, earlier: own === undefined };
          if (same?.secretStatus === "pending") return { ...reply, saved: undefined };
          if (same?.secretStatus === "saved" && same.apiKey === undefined) {
            const value = yield* collect(same).pipe(
              Effect.map((saved) => ({ ...reply, saved })),
              // Used or deleted: asking again is right, unless the agent named that very card.
              Effect.catchIf(
                (error) => error.reason === "value_gone" && own === undefined,
                () => Effect.succeed(undefined),
              ),
              Effect.mapError((error) => failure("orchestration_error", error.message)),
            );
            if (value !== undefined) return value;
          } else if (own !== undefined) return { ...reply, saved: undefined };
          yield* threadManagement
            .dispatch({
              type: "secret_request.record",
              // One clientRequestId may name a card of each kind; a shared id would replay the first.
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: input.apiKey === undefined ? "secret-pending" : "api-key-pending",
              }),
              threadId,
              runId: run.id,
              nodeId,
              turnItemId,
              ...asked,
              reason: cardText(input.reason, 500),
              ...(input.placeholder === undefined
                ? {}
                : { placeholder: cardText(input.placeholder, 160) }),
              ...(input.apiKey === undefined && delivery === "file" ? { delivery } : {}),
              secretStatus: "pending",
            })
            .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
          // The owner would otherwise allow a command this chat has changed since.
          for (const { id, runId, nodeId, label, reason, apiKey, secretStatus } of cards)
            if (
              secretStatus === "pending" &&
              runId !== null &&
              nodeId !== null &&
              replacesConnect(input.apiKey, apiKey)
            )
              yield* threadManagement
                .dispatch({
                  type: "secret_request.record",
                  commandId: CommandId.make(`secret-request:${id}:replaced`),
                  threadId,
                  runId,
                  nodeId,
                  turnItemId: id,
                  label,
                  reason,
                  ...(apiKey === undefined ? {} : { apiKey }),
                  secretStatus: "cancelled",
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not close a replaced key request", {
                      errorTag: error._tag,
                    }),
                  ),
                );
          return { card: undefined, saved: undefined, earlier: false };
        }).pipe(secretCardLock.withPermits(1));
        const status = card?.secretStatus ?? "pending";
        const resultStatus = status === "pending" ? "asked" : status;
        yield* Effect.annotateCurrentSpan({
          "secret_request.status": resultStatus,
          "secret_request.earlier_card": earlier,
        });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: resultStatus });
        const clientRequestId = card === undefined ? key : secretCardRequestId(card.id);
        if (status === "pending")
          return {
            status: "asked" as const,
            clientRequestId,
            note: earlier
              ? `The user already has this card, "${card?.label}". Keep working on what you can; a message arrives when they save or decline.${input.apiKey === undefined ? " Pass askAgain:true only for a different secret." : ""}`
              : "The user sees the card. Keep working on what you can; a message arrives when they save or decline.",
          };
        if (status !== "saved") return { status };
        if (saved === undefined)
          return {
            status: "api_key_saved" as const,
            note: "Key ready. Call list_api_keys to check its name, then prepare_api_key to get a command. Never ask for the value in chat.",
          };
        const again = earlier
          ? {
              clientRequestId,
              note: `The user already saved this in this chat, as "${card?.label}". If the value is wrong or you need a different secret, pass askAgain:true.`,
            }
          : input.askAgain === true
            ? { note: "This clientRequestId was already answered. To ask again, use a new one." }
            : {};
        const inParts = card?.fields !== undefined;
        if ("refs" in saved)
          return inParts
            ? { status, secretRefs: saved.refs, ...again }
            : { status, secretRef: saved.refs[0]!, ...again };
        const { files, deletedAt } = saved;
        return inParts
          ? { status, files, deletedAt, ...again }
          : { status, file: files[0]!, deletedAt, ...again };
      }).pipe(Effect.withSpan("OrchestratorMcpService.requestSecret")),

    usageLimits: (scope, input) =>
      Effect.gen(function* () {
        const { parent } = yield* loadCaller(scope);
        yield* refuseRestrictedCaller(
          threadManagement,
          parent?.thread,
          "Usage limits are not available in a linked chat.",
        );
        const { providerInstanceId } = input;
        // Pooled accounts are only part of the all-providers answer.
        const [providers] = yield* Effect.all(
          [
            providerRegistry.getProvidersForUsageLimits(providerInstanceId),
            providerInstanceId === undefined ? usageLimitSources.refreshStale : Effect.void,
          ],
          { concurrency: "unbounded" },
        );
        if (providerInstanceId !== undefined)
          yield* requireKnownProvider(providers, providerInstanceId);
        const sources = providerInstanceId === undefined ? yield* usageLimitSources.current : [];
        return collectUsageLimits(providers, sources, yield* Clock.currentTimeMillis, input);
      }),

    capabilities: (scope, input = {}) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        const access = yield* callerThreadAccess(threadManagement, parent?.thread);
        if (access.restricted) {
          const ownInstanceId = parent?.thread.modelSelection.instanceId;
          const ownModelSlug = parent?.thread.modelSelection.model;
          if (
            input.providerInstanceId !== undefined &&
            input.providerInstanceId !== ownInstanceId
          ) {
            return yield* failure(
              "capability_denied",
              "A linked chat can only inspect its own provider's capabilities.",
            );
          }
          const providers = ownInstanceId === undefined ? [] : yield* loadProviders;
          const ownProvider =
            ownInstanceId === undefined
              ? undefined
              : providers.find((provider) => provider.instanceId === ownInstanceId);
          const orchestrationCapableInstanceIds =
            ownProvider === undefined
              ? new Set<string>()
              : yield* loadOrchestrationCapableInstanceIds();
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError(() =>
              failure("orchestration_error", "Unable to read server settings."),
            ),
          );
          const modelPreferences = settings.providerModelPreferences ?? {};
          const now = yield* Clock.currentTimeMillis;
          const providerEntries: Array<OrchestratorMcpProviderCapability> = [];
          if (ownProvider !== undefined) {
            const canRun =
              providerConstraints(
                ownProvider,
                orchestrationCapableInstanceIds.has(ownProvider.instanceId),
              ).length === 0 && accountUnavailable(ownProvider, now) === undefined;
            const hidden = modelPreferences[ownProvider.instanceId]?.hiddenModels;
            const selectable = ownProvider.models.filter(
              (model) => model.isCustom || !hidden?.includes(model.slug),
            );
            const filtered = (
              input.modelSearch === undefined
                ? selectable.filter(
                    (model) =>
                      model.slug === ownModelSlug ||
                      (!model.isLegacy && !rulesOut(model.slug, ownProvider.instanceId)),
                  )
                : selectable.filter((model) =>
                    `${model.slug} ${model.name ?? ""}`
                      .toLowerCase()
                      .includes(input.modelSearch!.toLowerCase()),
                  )
            ).toSorted((left, right) =>
              left.slug === ownModelSlug ? -1 : right.slug === ownModelSlug ? 1 : 0,
            );
            const overview =
              input.providerInstanceId === undefined && input.modelSearch === undefined;
            const cursor = input.cursor ?? 0;
            const limit = input.limit ?? (overview ? 6 : 20);
            providerEntries.push({
              providerInstanceId: ownProvider.instanceId,
              driverKind: ownProvider.driver,
              models: filtered.slice(cursor, cursor + limit).map((model) => {
                const readsImages = model.capabilities?.imageInput;
                const family = modelRankingFamily(model, ownProvider);
                return {
                  id: model.slug,
                  ...(readsImages === false ? { images: false as const } : {}),
                  ...(ownProvider.driver === "codex" && model.capabilities?.audioInput === true
                    ? { audio: true as const }
                    : {}),
                  ...(readsAudioVideoFiles(ownProvider.driver, family)
                    ? { audioVideo: true as const }
                    : {}),
                  ...(family === model.slug ? {} : { family }),
                  ...(model.isLegacy ? { isLegacy: true } : {}),
                  ...(model.name && model.name !== model.slug ? { label: model.name } : {}),
                  ...(input.includeOptions && model.capabilities?.contextWindow !== undefined
                    ? { contextWindow: model.capabilities.contextWindow }
                    : {}),
                  ...(input.includeOptions && model.capabilities?.optionDescriptors !== undefined
                    ? { options: model.capabilities.optionDescriptors }
                    : {}),
                };
              }),
              ...(cursor + limit < filtered.length
                ? { totalModels: filtered.length, nextCursor: cursor + limit }
                : {}),
              ...(ownProvider.supportedRuntimeModes === undefined ||
              ownProvider.supportedRuntimeModes.length === 0
                ? {}
                : { runtimeModes: [...ownProvider.supportedRuntimeModes] }),
              ...(canRun ? {} : { canRunChildTask: false as const }),
            });
          }
          return {
            parentThreadId: parent?.thread.id ?? null,
            inheritedProviderInstanceId: ownInstanceId ?? null,
            inheritedModel: ownModelSlug ?? null,
            runtimeMode: limits.runtimeMode,
            interactionMode: limits.interactionMode,
            providers: providerEntries,
          };
        }
        // Refresh the controller inventory even when nobody has a picker open.
        // No harness or model endpoint is probed for this listing.
        const providers = yield* loadProviders;
        if (input.providerInstanceId !== undefined)
          yield* requireKnownProvider(providers, input.providerInstanceId);
        const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
        );
        const modelPreferences = settings.providerModelPreferences ?? {};
        const favorites = settings.favorites ?? [];
        const superseded = supersededFor(providers);
        const now = yield* Clock.currentTimeMillis;
        const modelFailures = yield* providerRegistry.getModelFailures;
        const runEvidence = Option.isSome(rankings)
          ? (yield* rankings.value.getSnapshot()).models
          : [];
        const evidenceByModel = new Map(
          runEvidence.map((model) => {
            const kind = input.taskKind;
            if (!kind) return [modelRankingSelectionKey(model), model.yourRuns] as const;
            const matching = model.byKind.find((group) => group.kind === kind);
            return [
              modelRankingSelectionKey(model),
              matching
                ? kind + " · " + matching.yourRuns
                : "No " + kind + " runs · overall " + model.yourRuns,
            ] as const;
          }),
        );
        const candidates = providers.filter(
          (provider) =>
            !(
              isModelScopeQwenInstanceId(provider.instanceId) &&
              provider.auth.status === "unauthenticated" &&
              provider.models.length === 0
            ) &&
            (input.providerInstanceId === undefined ||
              provider.instanceId === input.providerInstanceId),
        );
        // A search lists only the providers with a matching model: most have none, and
        // their empty entries made up most of a search's result.
        const overview = input.providerInstanceId === undefined && input.modelSearch === undefined;
        const routerSuggestion =
          input.task !== undefined &&
          input.task.trim().length > 0 &&
          Option.isSome(modelRouting) &&
          modelRouting.value.enabled
            ? yield* AutoModel.withinRouterDeadline(
                // Suggestions and fallbacks must pass delegation against the full catalog,
                // independent of the search and pagination of the capability listing.
                AutoModel.suggestModel(modelRouting.value, {
                  prompt: input.task,
                  sessionKind: "subagent",
                  taskKind: input.taskKind,
                  imageCount: 0,
                  hearing: hearingNeeded({ task: input.task, role: input.taskKind }),
                  providers,
                  settings,
                  projectId: parent?.thread.projectId ?? null,
                  orchestrationCapableInstanceIds,
                  parentThreadId: parent?.thread.id,
                  parentModel: parent?.thread.modelSelection.model,
                }),
              )
            : undefined;
        // Asked which model suits a job: answer with the pick and its backup, not every model.
        const picked =
          overview && input.cursor === undefined && routerSuggestion?.routes?.length
            ? Map.groupBy(routerSuggestion.routes, (route) => route.instanceId)
            : undefined;
        const listed = picked
          ? candidates.filter((provider) => picked.has(provider.instanceId))
          : candidates;
        const providerEntries = listed.flatMap<OrchestratorMcpProviderCapability>((provider) => {
          const account = accountUnavailable(provider, now);
          const scopedFailure =
            provider.recentFailure !== undefined &&
            failureModels(provider.recentFailure) !== undefined;
          const incident = incidentNote(provider.incident);
          // A primary can still cover one pool while another has run out. Only explain
          // the hold at account level if it leaves no selectable models.
          const hidden = modelPreferences[provider.instanceId]?.hiddenModels;
          let held: string | undefined;
          const selectable = provider.models.filter((model) => {
            if (!model.isCustom && hidden?.includes(model.slug)) return false;
            const reason = heldAsBackup(provider, providers, now, model.slug);
            held ??= reason;
            return reason === undefined;
          });
          const constraints = [
            ...providerConstraints(
              provider,
              orchestrationCapableInstanceIds.has(provider.instanceId),
            ),
            ...(held !== undefined && selectable.length === 0 ? [held] : []),
          ];
          const displayName =
            provider.driver === "acpRegistry" &&
            provider.models.some((model) => model.slug === "mistral-5-0-nano")
              ? "Mistral Vibe · Mistral cloud"
              : provider.displayName;
          const identity = {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            ...(displayName && displayName !== provider.instanceId ? { displayName } : {}),
          };
          if (overview && (constraints.length > 0 || account !== undefined)) {
            return [
              {
                ...identity,
                models: [],
                canRunChildTask: false as const,
                ...(constraints.length > 0
                  ? {
                      constraints: [!provider.enabled ? PROVIDER_DISABLED : constraints[0]!],
                    }
                  : { accountUnavailable: account }),
                ...(incident === undefined ? {} : { incident }),
              },
            ];
          }
          const dataUse = providerDataUse(provider);
          const pickedModels = picked?.get(provider.instanceId)?.map(({ model }) => model);
          const weeklyUsed = (pickedModels ?? [])
            .flatMap((model) => usageWindowsForModel(provider, model))
            .flatMap(({ kind, usedPercent }) => (kind === "weekly" ? [usedPercent] : []));
          const models = orderModelsForListing(provider, selectable, modelPreferences, favorites);
          // Agents are told never to pick a superseded or legacy model, or one the user rules
          // out, so the default listing leaves them out; a search that names one finds it.
          const filtered = pickedModels
            ? models.filter((model) => pickedModels.includes(model.slug))
            : input.modelSearch === undefined
              ? models.filter(
                  (model) =>
                    !model.isLegacy &&
                    !rulesOut(model.slug, provider.instanceId) &&
                    !superseded.has(
                      modelRankingSelectionKey({
                        instanceId: provider.instanceId,
                        model: model.slug,
                      }),
                    ),
                )
              : models.filter((model) =>
                  `${model.slug} ${model.name ?? ""}`
                    .toLowerCase()
                    .includes(input.modelSearch!.toLowerCase()),
                );
          if (
            input.modelSearch !== undefined &&
            input.providerInstanceId === undefined &&
            filtered.length === 0
          )
            return [];
          const cursor = input.cursor ?? 0;
          const limit = input.limit ?? (overview ? 6 : 20);
          return [
            {
              ...identity,
              models: filtered.slice(cursor, cursor + limit).map((model) => {
                const scopedAccount = scopedFailure
                  ? accountUnavailable(provider, now, model.slug)
                  : undefined;
                const scopedNote = scopedFailure
                  ? recentFailureNote(provider, now, model.slug)
                  : {};
                const modelFailure = modelFailures.get(
                  modelRankingSelectionKey({
                    instanceId: provider.instanceId,
                    model: model.slug,
                  }),
                );
                const newer = superseded.get(
                  modelRankingSelectionKey({
                    instanceId: provider.instanceId,
                    model: model.slug,
                  }),
                );
                const yourRuns = evidenceByModel.get(
                  modelRankingSelectionKey({
                    instanceId: provider.instanceId,
                    model: model.slug,
                  }),
                );
                const readsImages = model.capabilities?.imageInput;
                const unavailable = model.unavailableReason ?? scopedAccount?.reason;
                const family = modelRankingFamily(model, provider);
                return {
                  id: model.slug,
                  ...(yourRuns === undefined ? {} : { yourRuns }),
                  ...(modelFailure === undefined
                    ? scopedNote
                    : { recentFailure: modelFailureNote(modelFailure, now) }),
                  ...(readsImages === false ? { images: false as const } : {}),
                  ...(provider.driver === "codex" && model.capabilities?.audioInput === true
                    ? { audio: true as const }
                    : {}),
                  ...(readsAudioVideoFiles(provider.driver, family)
                    ? { audioVideo: true as const }
                    : {}),
                  ...(family === model.slug ? {} : { family }),
                  ...(model.isLegacy ? { isLegacy: true } : {}),
                  ...(model.name && model.name !== model.slug ? { label: model.name } : {}),
                  ...(input.includeOptions && model.capabilities?.contextWindow !== undefined
                    ? { contextWindow: model.capabilities.contextWindow }
                    : {}),
                  ...(input.includeOptions && model.capabilities?.optionDescriptors !== undefined
                    ? { options: model.capabilities.optionDescriptors }
                    : {}),
                  ...(newer
                    ? {
                        supersededBy: newer.model,
                        supersededByProviderInstanceId: newer.instanceId,
                      }
                    : {}),
                  ...(unavailable ? { unavailable } : {}),
                };
              }),
              // Defaults are left out: agents read this list before every delegation.
              ...(cursor + limit < filtered.length
                ? { totalModels: filtered.length, nextCursor: cursor + limit }
                : {}),
              ...(provider.supportedRuntimeModes === undefined ||
              provider.supportedRuntimeModes.length === 0
                ? {}
                : { runtimeModes: [...provider.supportedRuntimeModes] }),
              ...(constraints.length === 0 && account === undefined
                ? {}
                : { canRunChildTask: false as const }),
              ...(constraints.length === 0 ? {} : { constraints: [...constraints] }),
              ...(account ? { accountUnavailable: account } : recentFailureNote(provider, now)),
              ...(incident === undefined ? {} : { incident }),
              ...(dataUse === undefined ? {} : { dataUse }),
              ...(weeklyUsed.length === 0
                ? {}
                : { weeklyUsedPercent: Math.round(Math.max(...weeklyUsed)) }),
              ...(provider.usageLimits?.balance === undefined
                ? {}
                : { balance: formatCompactUsageBalance(provider.usageLimits.balance) }),
            },
          ];
        });
        return {
          parentThreadId: parent?.thread.id ?? null,
          inheritedProviderInstanceId: parent?.thread.modelSelection.instanceId ?? null,
          inheritedModel: parent?.thread.modelSelection.model ?? null,
          runtimeMode: limits.runtimeMode,
          interactionMode: limits.interactionMode,
          ...(routerSuggestion?.routerPick === undefined
            ? {}
            : { routerPick: routerSuggestion.routerPick }),
          ...(picked === undefined ? {} : { more: ROUTER_PICK_ONLY_NOTE }),
          providers: providerEntries,
          ...(scope.thread === undefined
            ? {
                features: {
                  appOwnedSubagents: true,
                  asyncPolling: true,
                  cancellation: true,
                  batchThreadCreation: true,
                  threadManagement: true,
                  incrementalThreadRead: true,
                  scheduledTasks: true,
                  maxBatchThreads: 20,
                },
              }
            : {}),
        };
      }),
    autoObjection: (scope, input) =>
      Effect.gen(function* () {
        const { target } = input;
        if (
          input.modelReason !== undefined ||
          target?.model === undefined ||
          target.userNamedModel === true ||
          AutoModel.asksForAuto(target)
        )
          return undefined;
        const suggestion = yield* previewAuto(scope, input);
        const pick = suggestion?.routes?.[0]?.model;
        return pick === undefined || pick === target.model
          ? undefined
          : AutoModel.objection(pick, suggestion?.why);
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
    noteOverruledAuto: (scope, input, taskId) =>
      Effect.gen(function* () {
        const { target, modelReason } = input;
        if (
          modelReason === undefined ||
          target?.model === undefined ||
          target.userNamedModel === true ||
          AutoModel.asksForAuto(target) ||
          scope.thread === undefined ||
          Option.isNone(modelRouting) ||
          modelRouting.value.recordLeadOverride === undefined
        )
          return;
        const suggestion = yield* previewAuto(scope, input);
        const pick = suggestion?.routes?.[0]?.model;
        if (suggestion === undefined || pick === undefined || pick === target.model) return;
        const taskKind = AutoModel.taskKindForRole(input.role);
        yield* modelRouting.value.recordLeadOverride({
          parentThreadId: scope.thread.threadId,
          taskId,
          ...(taskKind === undefined ? {} : { taskKind }),
          domain: suggestion.domain,
          recommendedModel: pick,
          chosenModel: target.model,
          reason: modelReason,
        });
        // The start is done and must not wait for the router's second look.
      }).pipe(Effect.ignoreCause, Effect.forkIn(layerScope), Effect.asVoid),
    delegateTask: (
      callerScope,
      input,
      beforeStart?: BeforeDelegate,
      callerSteer?: Effect.Effect<void, OrchestratorMcpFailure>,
      callDeadlineMs?: number,
      deferAcknowledgement?: DeferAcknowledgement,
      council?: {
        readonly autoWithout: ReadonlySet<string> | undefined;
        readonly ready: Effect.Effect<void>;
        readonly accepted: (taskId: NodeId) => void;
      },
    ) =>
      Effect.gen(function* () {
        const callStartedAtMs = yield* Clock.currentTimeMillis;
        const steer =
          input.mode === "wait"
            ? (callerSteer ??
              (yield* captureCallerSteer(callerScope).pipe(
                Effect.provideService(
                  ThreadManagementService.ThreadManagementService,
                  threadManagement,
                ),
              )))
            : Effect.never;
        const scope = yield* requireThreadCaller(callerScope, "delegate_task");
        // A long chat holds thousands of turns, messages and past subagents: read none of them.
        const parent = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["runs", "subagents"], {
            activeRunsOnly: true,
            subagentsFailedSince: DateTime.subtractDuration(
              yield* DateTime.now,
              RECENT_QUOTA_FAILURE,
            ),
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentRun =
          ThreadManagementService.latestActiveRun(parent) ??
          (yield* backgroundSubagentRun(scope, parent));
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure("parent_not_active", TURN_ENDED);
        }
        const key = yield* requestKey(input.clientRequestId);
        const commandFor = (requestKey: string) =>
          stableCommandId({ scope, requestKey, operation: "delegate-task" });
        const localRetry = input.clientRequestId !== undefined;
        let commandId = localRetry ? yield* delegationAttempt(key, commandFor) : commandFor(key);
        if (localRetry && !(yield* threadManagement.hasReceipt(commandId)))
          commandId = (yield* delegationBeforeRestart(scope, parentRun, key)) ?? commandId;
        const parentNodeId = parentRun.rootNodeId;
        let workflowDelegation = false;
        const originalInput = input;
        const create = (
          planned: OrchestratorMcpDelegateTaskInput,
          context?: WorkflowContextRecord,
          admit?: (
            command: Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>,
          ) => Effect.Effect<void, WorkflowsError>,
          admittedAttachments?: ReadonlyArray<ChatAttachment>,
        ) =>
          Effect.gen(function* () {
            let committedSnapshot: string | undefined;
            workflowDelegation = context !== undefined;
            const input =
              (beforeStart ? yield* beforeStart(workflowDelegation) : undefined) ?? planned;
            if (input.target?.userNamedAccount && input.target.providerInstanceId === undefined) {
              return yield* failure(
                "invalid_request",
                "A user-named account requires providerInstanceId.",
              );
            }
            // A workflow retry can omit the isolation supplied by its box.
            if (
              input.withEdits &&
              (input.isolation === "shared" ||
                (!workflowDelegation && input.isolation !== "worktree"))
            ) {
              return yield* failure(
                "invalid_request",
                "withEdits requires isolation: worktree. Shared isolation already sees parent edits.",
              );
            }
            const isRetryOfAcceptedDelegation = yield* threadManagement.hasReceipt(commandId);
            // Dispatch replays an existing receipt before examining the command's
            // payload. Do not resolve a mutable provider catalog for that replay.
            const target: ResolvedTarget & {
              readonly runtimeMode: RuntimeMode;
              readonly autoModel?: ThreadAutoModel;
            } = isRetryOfAcceptedDelegation
              ? {
                  modelSelection: parent.thread.modelSelection,
                  supportedRuntimeModes: undefined,
                  runtimeMode: parent.thread.runtimeMode,
                }
              : yield* resolveAutoOr(
                  input,
                  parent,
                  yield* loadProviders,
                  (target, providers, why) =>
                    Effect.gen(function* () {
                      const resolved = yield* resolveTargetRechecking({
                        projectId: parent.thread.projectId,
                        defaultSelection: parent.thread.modelSelection,
                        target,
                        providers,
                        skipProjectEnablementFilter: false,
                        routed: why !== undefined,
                        words: [input.title, input.modelReason],
                      });
                      yield* refuseRecentDelegatedQuotaFailure(
                        parent.subagents,
                        resolved.modelSelection,
                      );
                      const runtimeMode = yield* resolveRuntimeMode(
                        parent.thread.runtimeMode,
                        input.runtimeMode,
                        resolved,
                      );
                      return {
                        ...resolved,
                        runtimeMode,
                        ...(why && {
                          autoModel: AutoModel.autoPickRecord(resolved.modelSelection, why),
                        }),
                      };
                    }),
                  council?.autoWithout,
                );
            const { runtimeMode } = target;
            const interactionMode = isRetryOfAcceptedDelegation
              ? parent.thread.interactionMode
              : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
            let workspaceStrategy: OrchestrationV2WorkspacePreparation | undefined;
            /** Tells the caller how its request was adjusted to run. */
            let notice: string | undefined;
            if (input.repositoryPath !== undefined && !isRetryOfAcceptedDelegation) {
              if (!isAbsolutePath(input.repositoryPath)) {
                return yield* failure(
                  "invalid_request",
                  "repositoryPath must be an absolute path.",
                );
              }
              const access = yield* callerThreadAccess(threadManagement, parent.thread);
              if (access.restricted) {
                const project = yield* requireProject(parent.thread.projectId);
                const callerWorkspace = parent.thread.worktreePath ?? project.workspaceRoot;
                const [requestedPath, allowedPath] = yield* Effect.all([
                  canonicalWorkspacePath(input.repositoryPath),
                  canonicalWorkspacePath(callerWorkspace),
                ]);
                if (requestedPath !== allowedPath) {
                  return yield* failure(
                    "capability_denied",
                    "A linked chat can only delegate inside its own workspace.",
                  );
                }
              }
              if (Option.isSome(fileSystem)) {
                const folder = yield* fileSystem.value
                  .stat(input.repositoryPath)
                  .pipe(Effect.option);
                if (Option.isNone(folder) || folder.value.type !== "Directory")
                  return yield* failure(
                    "invalid_request",
                    `Cannot open folder "${input.repositoryPath}". Check repositoryPath.`,
                  );
              }
            }
            if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
              const project = yield* requireProject(parent.thread.projectId);
              const cwd =
                input.repositoryPath ?? parent.thread.worktreePath ?? project.workspaceRoot;
              const snapshot = input.withEdits
                ? yield* Effect.acquireRelease(
                    gitDriver
                      .captureParentEdits(cwd)
                      .pipe(Effect.mapError((error) => failure("invalid_request", error.message))),
                    (snapshot) =>
                      snapshot.directory === committedSnapshot
                        ? Effect.void
                        : gitDriver.discardParentEdits(snapshot.directory),
                  )
                : undefined;
              if (snapshot) {
                notice = snapshotNotice(snapshot);
              }
              const checkout = snapshot ? undefined : yield* readCheckout(cwd);
              const base = snapshot
                ? Option.some({ commitSha: snapshot.baseCommit })
                : Option.fromNullishOr(checkout?.head);
              // A parent working in its own worktree (often a child itself) whose
              // project root cannot reach that commit (a scratch folder) is the
              // source; otherwise the project's repository is, setup files included.
              const parentIsSource =
                Option.isSome(base) &&
                input.repositoryPath === undefined &&
                cwd !== project.workspaceRoot &&
                !(yield* hasCommit(commitKey(project.workspaceRoot, base.value.commitSha)));
              if (Option.isSome(base)) {
                // The child starts from the commit alone; surface leftover tracked
                // edits instead of dropping them silently. Best effort: a failed
                // check must not block the delegation.
                const leftBehind = checkout?.trackedChanges ?? 0;
                if (leftBehind > 0)
                  notice = `Edits to ${leftBehind} tracked ${leftBehind === 1 ? "file" : "files"} omitted. Use withEdits:true.`;
                const sourcePath = input.repositoryPath ?? (parentIsSource ? cwd : undefined);
                const baseBranch = checkout ? checkout.branch : yield* readBranch(cwd);
                workspaceStrategy = {
                  type: "worktree",
                  baseRef: base.value.commitSha,
                  ...(baseBranch.length === 0 ? {} : { baseBranch }),
                  ...(snapshot ? { parentSnapshot: snapshot.directory } : {}),
                  startFromOrigin: false,
                  ...(sourcePath === undefined ? {} : { sourcePath }),
                };
              } else {
                if (workflowDelegation)
                  return yield* failure(
                    "invalid_request",
                    "This workflow box requires a Git worktree. Pass repositoryPath with a committed Git checkout.",
                  );
                // A scratch chat's folder is not a Git checkout. Sharing it instead would
                // put edits the caller asked to isolate where it did not expect them.
                return yield* failure("invalid_request", noWorktreeRefusalMessage(cwd));
              }
            } else if (input.repositoryPath !== undefined && !isRetryOfAcceptedDelegation) {
              workspaceStrategy = { type: "existing_worktree", worktreePath: input.repositoryPath };
            }
            // ThreadManagementService.dispatch is the chokepoint for this command
            // type's own enablement check, using the same command id and its
            // receipt-replay exemption, so no separate assert runs here.
            const command = {
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: input.task,
              ...(taskRole(input) === undefined ? {} : { role: taskRole(input) }),
              ...(input.teamBoard === undefined ? {} : { teamBoard: input.teamBoard }),
              ...(context ? { context: { version: 1, records: [context] } } : {}),
              ...(input.title === undefined ? {} : { title: input.title }),
              modelSelection: target.modelSelection,
              ...(target.autoModel === undefined ? {} : { autoModel: target.autoModel }),
              runtimeMode,
              interactionMode,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call, so a wake is
              // only needed if the parent settled first (timeout, disconnect).
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            } satisfies Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>;
            if (council) yield* council.ready;
            const result = yield* withLocalAttachments(
              admittedAttachments ? undefined : input.attachmentPaths,
              parent,
              derive.delegatedTaskThread({ commandId }),
              {
                commandId,
                threadId: scope.thread.threadId,
                type: "delegated_task.request",
              },
              (attachments, keepForRecovery) =>
                Effect.gen(function* () {
                  const files = admittedAttachments ?? attachments;
                  const prepared = files.length ? { ...command, attachments: files } : command;
                  if (admit) {
                    yield* admit(prepared).pipe(
                      Effect.mapError((e) => failure("invalid_request", e.message)),
                    );
                    keepForRecovery();
                  }
                  return yield* threadManagement.dispatch(prepared).pipe(
                    Effect.tap(({ storedEvents }) =>
                      Effect.sync(() => {
                        // Concurrent retries can capture different snapshots before either commits.
                        const run = storedEvents.find(({ event }) => event.type === "run.created");
                        const preparation =
                          run?.event.type === "run.created"
                            ? run.event.payload.workspacePreparation
                            : undefined;
                        if (preparation?.type === "worktree")
                          committedSnapshot = preparation.parentSnapshot;
                      }),
                    ),
                    Effect.uninterruptible,
                    Effect.catch((error) =>
                      Effect.gen(function* () {
                        if (
                          !isRetryOfAcceptedDelegation &&
                          error._tag === "OrchestratorDispatchError" &&
                          (yield* threadManagement.hasReceipt(commandId, {
                            acceptedOnly: true,
                            threadId: scope.thread.threadId,
                          }))
                        ) {
                          const acceptedId = derive.delegatedTaskNode({ commandId });
                          council?.accepted(acceptedId);
                          if (input.mode === "wait") {
                            yield* upgradeTaskWake(scope, acceptedId, key).pipe(Effect.ignoreCause);
                          }
                          return yield* acceptedTaskUnavailable(acceptedId);
                        }
                        return yield* error._tag === "ThreadManagementProviderInstanceDisabledError"
                          ? threadManagementFailure(error)
                          : failure(
                              "orchestration_error",
                              `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                            );
                      }),
                    ),
                  );
                }),
            );
            const taskEvent = result.storedEvents.find(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.origin === "app_owned",
            );
            if (taskEvent?.event.type !== "subagent.updated") {
              return yield* failure(
                "orchestration_error",
                "Delegated task command did not produce a task projection.",
              );
            }
            // A concurrent call can win the key after the receipt check. Compare the committed
            // brief, allowing the plan a workflow appends before any preceding results.
            const prompt = taskEvent.event.payload.prompt;
            if (
              originalInput.clientRequestId !== undefined &&
              !scope.requestNamespace.startsWith(WORKFLOW_START) &&
              prompt !== originalInput.task &&
              !result.storedEvents.some(
                ({ event }) =>
                  event.type === "message.updated" &&
                  event.payload.context?.records.some(
                    (record) =>
                      record.kind === "workflow" &&
                      !("payload" in record) &&
                      record.plan !== undefined &&
                      prompt.startsWith(`${originalInput.task}\n\n${record.plan}`),
                  ),
              )
            )
              return yield* failure(
                "invalid_request",
                reusedTaskKey(taskReference(taskEvent.event.payload.id)),
              );
            const taskId = taskEvent.event.payload.id;
            const childThreadId = taskEvent.event.payload.childThreadId;
            const childRunEvent = result.storedEvents.find(
              (stored) =>
                stored.event.type === "run.created" && stored.event.threadId === childThreadId,
            );
            if (
              originalInput.clientRequestId !== undefined &&
              !scope.requestNamespace.startsWith(WORKFLOW_START) &&
              // A box supplies its own workspace. After a restart only the raw request
              // and the receipt (including the plan checked above) may be left.
              !workflowDelegation &&
              prompt === originalInput.task &&
              childRunEvent?.event.type === "run.created" &&
              !matchesTaskWorkspace(input, childRunEvent.event.payload.workspacePreparation)
            )
              return yield* changedTaskWorkspace(taskReference(taskId));
            council?.accepted(taskId);
            if (
              committedSnapshot !== undefined &&
              (workspaceStrategy?.type !== "worktree" ||
                workspaceStrategy.parentSnapshot !== committedSnapshot)
            )
              notice = "The subagent started from the parent's edits.";
            // Pairs with the owner's own Stop on a subagent (modelRouting/ownerSignals.ts);
            // a lead's task_cancel never counts.
            if (Option.isSome(modelRouting) && modelRouting.value.observeSubagentDelegated) {
              const taskKind = AutoModel.taskKindForRole(input.role);
              yield* modelRouting.value
                .observeSubagentDelegated({
                  parentThreadId: scope.thread.threadId,
                  model: target.modelSelection.model,
                  ...(taskKind === undefined ? {} : { taskKind }),
                  taskId,
                  prompt: input.task,
                  byAuto: target.autoModel !== undefined,
                })
                .pipe(Effect.ignoreCause);
            }
            if (
              childThreadId !== null &&
              childRunEvent?.event.type === "run.created" &&
              childRunEvent.event.payload.workspacePreparation !== undefined
            ) {
              yield* threadLaunch.prepareRun({
                commandId,
                threadId: childThreadId,
                runId: childRunEvent.event.payload.id,
              });
            }

            const withNotice = (result: DelegateTaskDetails) =>
              notice === undefined && target.notice === undefined
                ? result
                : { ...result, notice: [target.notice, notice].filter(Boolean).join(" ") };
            return withNotice(
              yield* readTask(scope, taskId, false, deferAcknowledgement ?? true).pipe(
                Effect.catch(() =>
                  (input.mode === "wait"
                    ? upgradeTaskWake(scope, taskId, key).pipe(Effect.ignoreCause)
                    : Effect.void
                  ).pipe(Effect.andThen(Effect.fail(acceptedTaskUnavailable(taskId)))),
                ),
              ),
            );
          }).pipe(Effect.scoped);
        // Unordered reads skip a whole-thread sort. Only when several workflow-bearing user
        // messages share the active run is their order needed, to pick the latest steer.
        const workflowMessagesOnParentRun = Option.isSome(workflows)
          ? (yield* threadManagement
              .getThreadRecords(scope.thread.threadId, ["messages"], {
                messageRunIds: [parentRun.id],
                messageRoles: ["user"],
                unorderedMessages: true,
              })
              .pipe(Effect.mapError(threadManagementFailure))).messages.filter((m) =>
              m.context?.records.some((r) => r.kind === "workflow" && !("payload" in r)),
            )
          : [];
        const workflowContext =
          workflowMessagesOnParentRun.length === 0
            ? undefined
            : workflowMessagesOnParentRun.length === 1
              ? workflowMessagesOnParentRun[0]!.context
              : (yield* threadManagement
                  .getThreadRecords(scope.thread.threadId, ["messages"], {
                    messageIds: workflowMessagesOnParentRun.map((m) => m.id),
                    messageRoles: ["user"],
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      failure(
                        "orchestration_error",
                        `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
                      ),
                    ),
                  )).messages
                  .toReversed()
                  .find(
                    (m) =>
                      m.runId === parentRun.id &&
                      m.context?.records.some((r) => r.kind === "workflow" && !("payload" in r)),
                  )?.context;
        const initial = yield* Option.isSome(workflows)
          ? workflows.value
              .delegate(
                scope.thread.threadId,
                commandId,
                input,
                parent.thread.modelSelection,
                create,
                workflowContext,
              )
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "WorkflowsError"
                    ? failure("invalid_request", error.message)
                    : error,
                ),
              )
          : create(input);
        if (input.mode !== "wait") return initial;
        const taskId = initial.taskId;
        const withNotice = (result: DelegateTaskDetails) =>
          initial.notice === undefined ? result : { ...result, notice: initial.notice };
        const maxWaitMs = yield* callerMaxWaitTimeoutMs(scope);
        const requestedTimeoutMs = Math.max(1, input.timeoutMs ?? DEFAULT_TASK_WAIT_TIMEOUT_MS);
        const budget = yield* resolveWaitBudget({
          callStartedAtMs,
          requestedTimeoutMs,
          maxWaitMs,
          ...(callDeadlineMs === undefined ? {} : { callDeadlineMs }),
        });
        const timeoutMs = budget.timeoutMs;
        const cappedByAgentLimit = budget.cappedByAgentLimit;
        // A wait that ends without a terminal result gives up delivery, including a
        // tools/call cancelled by a steer: upgrade so a later terminal wakes the
        // parent even mid-turn. Best effort; settled_only still wakes a settled
        // parent if the upgrade fails.
        const upgradeWake = upgradeTaskWake(scope, taskId, key);
        const delivered = (waited: Option.Option<DelegateTaskDetails>) =>
          Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
        // The finalizer runs uninterruptibly, so a cancel right after the wait returns still upgrades.
        const readMember = (timedOut = false) =>
          readTask(scope, taskId, timedOut, deferAcknowledgement ?? true).pipe(
            Effect.mapError(() => acceptedTaskUnavailable(taskId)),
          );
        const waitEffect =
          timeoutMs === 0
            ? Effect.succeed(Option.none())
            : waitForTask(scope, taskId, timeoutMs, readMember());
        const outcome = yield* raceWithSteer(waitEffect, steer).pipe(
          Effect.mapError(() => acceptedTaskUnavailable(taskId)),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && Option.isSome(exit.value) && delivered(exit.value.value)
              ? Effect.void
              : upgradeWake,
          ),
        );
        const waited = Option.flatten(outcome);
        if (Option.isSome(waited) && delivered(waited)) return withNotice(waited.value);
        const result = withNotice(
          yield* readMember(Option.isSome(outcome) && Option.isNone(waited)),
        );
        if (Option.isNone(outcome)) {
          return { ...result, notice: [result.notice, STEER_NOTICE].filter(Boolean).join(" ") };
        }
        return result.waitTimedOut === true && cappedByAgentLimit
          ? {
              ...result,
              notice: [result.notice, delegateWaitLimitNotice(budget.limitMs)]
                .filter(Boolean)
                .join(" "),
            }
          : result;
      }).pipe(Effect.map(withTaskReference)),
    gradeTasks: (callerScope, grades) =>
      Effect.gen(function* () {
        const skipped: Array<{ taskId?: string; reason: string }> = [];
        if (grades === undefined) return { saved: 0, skipped };
        if (!Array.isArray(grades)) return { saved: 0, skipped: [{ reason: "invalid grades" }] };
        const accepted: Array<RecordedGrade & { taskId: NodeId; runTaskId?: NodeId }> = [];
        const acceptedReferences: NodeId[] = [];
        let grader: RecordedGrade["grader"] | null;
        for (const raw of grades) {
          const checked = decodeTaskGrade(raw);
          const taskId =
            raw !== null &&
            typeof raw === "object" &&
            "taskId" in raw &&
            typeof raw.taskId === "string"
              ? raw.taskId
              : undefined;
          if (Option.isNone(checked)) {
            skipped.push({ ...(taskId === undefined ? {} : { taskId }), reason: "invalid grade" });
            continue;
          }
          const { taskId: id, score, note } = checked.value;
          const grade = {
            taskId: id,
            score,
            ...(note === undefined ? {} : { note: note.slice(0, 80) }),
          };
          if (Option.isNone(rankings) || !gradingOn) {
            skipped.push({ taskId: id, reason: "grading disabled" });
            continue;
          }
          const result = yield* Effect.gen(function* () {
            const scope = yield* requireThreadScope(callerScope, "grades");
            const details = yield* readTaskDetails(scope, id);
            const task = details.task;
            if (!isTerminalTaskStatus(task.status)) return "unfinished";
            // A run the provider or the app cut short says nothing about the model's work,
            // whatever it wrote before it ended.
            if (task.status === "failed") return "ended on a provider failure";
            // A follow-up (t3_thread_send) continues the child its original task forked, and
            // shares that task's ranked run, as the rankings projection hook records it.
            const child = (yield* threadManagement
              .getThreadRecords(task.childThreadId, [])
              .pipe(Effect.mapError(threadManagementFailure))).thread;
            if (child.title.startsWith("Council: ")) return "not ranked";
            const original =
              child.forkedFrom?.type === "node" && child.forkedFrom.nodeId !== task.taskId
                ? child.forkedFrom.nodeId
                : undefined;
            if (grader === undefined) {
              const callerRunId = yield* activeCallerRunId(scope);
              const parent = yield* threadManagement
                .getThreadRecords(
                  scope.thread.threadId,
                  ["runs"],
                  callerRunId === undefined ? { activeRunsOnly: true } : { runIds: [callerRunId] },
                )
                .pipe(Effect.mapError(threadManagementFailure));
              const candidates = parent.runs.filter(
                (run) =>
                  run.providerInstanceId === scope.thread.providerInstanceId &&
                  (callerRunId === undefined
                    ? ThreadManagementService.isActiveRun(run)
                    : run.id === callerRunId),
              );
              // A later queued model is not the one making this tool call.
              grader = null;
              if (candidates.length === 1) {
                const model = candidates[0]!.modelSelection.model;
                const provider = (yield* loadProviders).find(
                  (candidate) => candidate.instanceId === scope.thread.providerInstanceId,
                );
                grader = {
                  instanceId: scope.thread.providerInstanceId,
                  family: modelRankingFamily(
                    provider?.models.find((candidate) => candidate.slug === model) ?? {
                      slug: model,
                    },
                    provider ?? { driver: scope.thread.providerInstanceId },
                  ),
                };
              }
            }
            accepted.push({
              ...grade,
              taskId: task.taskId,
              ...(original === undefined ? {} : { runTaskId: original }),
              ...(grader ? { grader } : {}),
            });
            acceptedReferences.push(id);
            return undefined;
          }).pipe(Effect.catchCause(() => Effect.succeed("unavailable")));
          if (result !== undefined) skipped.push({ taskId: id, reason: result });
        }
        if (accepted.length === 0 || Option.isNone(rankings)) return { saved: 0, skipped };
        const outcome = yield* rankings.value.gradeMany(accepted).pipe(
          Effect.map(({ unmatched }) => ({ saved: true, unmatched })),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestrator-mcp.grade-skipped", { cause }).pipe(
              Effect.as({ saved: false, unmatched: [] as ReadonlyArray<NodeId> }),
            ),
          ),
        );
        if (!outcome.saved) {
          for (const taskId of acceptedReferences) skipped.push({ taskId, reason: "save failed" });
          return { saved: 0, skipped };
        }
        accepted.forEach((grade, index) => {
          if (outcome.unmatched.includes(grade.taskId))
            skipped.push({ taskId: acceptedReferences[index]!, reason: "not ranked" });
        });
        return { saved: accepted.length - outcome.unmatched.length, skipped };
      }),
    taskStatus: (callerScope, taskId, waitForChangeMs, options) =>
      Effect.gen(function* () {
        const acknowledge = options?.acknowledge ?? true;
        const scope = yield* requireThreadScope(callerScope, "task_status");
        const read = readTaskDetails(scope, taskId, false, acknowledge);
        if (waitForChangeMs !== undefined) {
          const task = read.pipe(Effect.map((details) => details.task));
          const waited = yield* waitForTask(
            scope,
            taskId,
            Math.min(25_000, Math.max(1, waitForChangeMs)),
            task,
            (initial, latest) =>
              taskReady(latest) || taskFingerprint(initial) !== taskFingerprint(latest),
            false,
          );
          if (Option.isSome(waited)) return waited.value;
          const latest = yield* task;
          return taskReady(latest) ? latest : { ...latest, waitTimedOut: true as const };
        }
        const { task, owesWake } = yield* read;
        if (taskReady(task) || task.notice === WAITING_FOR_INTERNET) return task;
        const since = repeatTaskChecks(
          `${scope.thread.threadId}\u0000${task.taskId}`,
          taskFingerprint(task),
          yield* Clock.currentTimeMillis,
        );
        if (since === undefined) return task;
        return owesWake
          ? {
              ...task,
              notice:
                "Unchanged; you'll be woken when it finishes or asks. Do your own work or end the turn.",
            }
          : task;
      }).pipe(Effect.map(withTaskReference)),
    taskTeamStatus: (callerScope, cursor) =>
      Effect.gen(function* () {
        const scope = yield* requireThreadScope(callerScope, "task_status");
        yield* requireCapability(scope);
        const parent = scope.thread.threadId;
        const { subagents } = yield* threadManagement
          .getThreadRecords(parent, ["subagents"])
          .pipe(Effect.mapError(threadManagementFailure));
        // The same direct-child gate as one task's read: a grandchild's record names its own parent.
        const owned = subagents.filter(
          (task) =>
            task.origin === "app_owned" && task.threadId === parent && task.childThreadId !== null,
        );
        const now = yield* Clock.currentTimeMillis;
        // Use the last report from each peer. A waiting status by itself does not establish
        // that a child needs input. No list operation may acknowledge a request or contact a peer.
        const rows = owned.toReversed().map((task) => ({ task, state: teamTaskState(task, now) }));
        const live = rows.filter((row) => !row.state.terminal);
        const asksQuestion = (task: OrchestrationV2Subagent) => {
          if (task.remote !== undefined || task.childThreadId === null)
            return Effect.succeed(false);
          return threadManagement
            .getThreadRecords(task.childThreadId, ["runtimeRequests"], {
              pendingRuntimeRequestsOnly: true,
            })
            .pipe(
              Effect.map((child) => pendingTaskNeeds(child) !== undefined),
              Effect.orElseSucceed(() => false),
            );
        };
        const asking = yield* Effect.forEach(live, (row) => asksQuestion(row.task), {
          concurrency: TASK_TEAM_READS,
        });
        const blocked = new Set(live.filter((_, index) => asking[index]));
        // Blocked, then live, then finished; newest first within each.
        const sorted = [
          ...blocked,
          ...live.filter((row) => !blocked.has(row)),
          ...rows.filter((row) => row.state.terminal),
        ];
        const next = cursor + (cursor === 0 ? teamFirstPage(live.length) : TASK_TEAM_PAGE);
        const tasks = yield* Effect.forEach(
          sorted.slice(cursor, next),
          (row) =>
            Effect.gen(function* () {
              const { task, state } = row;
              const title = subagentLabel(task);
              return {
                taskId: taskReference(task.id),
                ...(title === undefined ? {} : { title }),
                status: state.status,
                ...(task.model === null ? {} : { model: task.model }),
                ...(task.remote !== undefined ? { computer: "unknown" as const } : {}),
                age: state.age,
                ...(task.usageLimitPause === undefined
                  ? {}
                  : { usageLimitPause: task.usageLimitPause }),
                ...(blocked.has(row) ? { needsInput: true as const } : {}),
                ...(state.hasResult ? { hasResult: true as const } : {}),
              } satisfies OrchestratorMcpTaskTeamEntry;
            }),
          { concurrency: TASK_TEAM_READS },
        );
        return {
          tasks,
          total: sorted.length,
          ...(next < sorted.length ? { nextCursor: next } : {}),
        };
      }),
    cancelTask: (callerScope, input) =>
      Effect.gen(function* () {
        const scope = yield* requireThreadScope(callerScope, "task_cancel");
        const current = yield* readTask(scope, input.taskId);
        const key = yield* requestKey(input.clientRequestId);
        const parentProjection = yield* loadRecords(scope.thread.threadId, ["subagents"], {
          subagentIds: [current.taskId],
        });
        // Cancelling stops the child and every task under it, each a write to a
        // thread its user may have raised above the parent's modes since it was
        // delegated. All of them are checked before anything is stopped.
        const assertStoppable = (threadId: ThreadId): Effect.Effect<void, OrchestratorMcpFailure> =>
          Effect.gen(function* () {
            const shell = yield* threadManagement
              .getThreadShell(threadId)
              .pipe(Effect.mapError(threadManagementFailure));
            // A deleted thread takes no stop, but the tasks under it still do.
            if (shell !== null && shell.deletedAt === null) {
              yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
              yield* resolveInteractionMode(
                parentProjection.thread.interactionMode,
                shell.interactionMode,
              );
            }
            const { subagents } = yield* threadManagement
              .getThreadRecords(threadId, ["subagents"])
              .pipe(Effect.mapError(threadManagementFailure));
            for (const task of subagents) {
              if (
                task.origin === "app_owned" &&
                task.remote === undefined &&
                task.childThreadId !== null
              ) {
                yield* assertStoppable(task.childThreadId);
              }
            }
          });
        const parentTask = parentProjection.subagents.find(
          (task) => task.id === current.taskId && task.origin === "app_owned",
        );
        const disposeCompletionDelivery =
          parentTask?.completionDelivery?.state === "disposed"
            ? Effect.void
            : threadManagement
                .dispatch({
                  type: "delegated_task.completion-delivery.dispose",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "cancel-task-completion-delivery",
                  }),
                  parentThreadId: scope.thread.threadId,
                  taskId: current.taskId,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
        // A send owns one queued message, not the child's queue or running work.
        const sentMessageId = threadSendMessageId(current.taskId);
        if (sentMessageId !== undefined && parentTask !== undefined) {
          const child = yield* loadRecords(current.childThreadId, ["runs"]);
          const sentRun = child.runs.find((run) => run.userMessageId === sentMessageId);
          if (sentRun?.status === "cancelled") {
            yield* disposeCompletionDelivery;
            return {
              taskId: current.taskId,
              status: "cancelled",
            } satisfies OrchestratorMcpTaskCancelResult;
          }
          if (
            sentRun?.status === "queued" &&
            child.thread.lineage.parentEnvironmentId === undefined &&
            child.thread.lineage.parentThreadId === scope.thread.threadId &&
            child.thread.lineage.relationshipToParent === "subagent"
          ) {
            yield* resolveRuntimeMode(
              parentProjection.thread.runtimeMode,
              child.thread.runtimeMode,
            );
            yield* resolveInteractionMode(
              parentProjection.thread.interactionMode,
              child.thread.interactionMode,
            );
            const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
            yield* threadManagement
              .dispatch({
                type: "queued-run.cancel",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-queued-send",
                }),
                threadId: current.childThreadId,
                runId: sentRun.id,
              })
              .pipe(
                Effect.provideService(DispatchModeLimit, {
                  runtimeMode: parentProjection.thread.runtimeMode,
                  interactionMode: parentProjection.thread.interactionMode,
                  refused,
                }),
                Effect.catch((error) =>
                  Effect.flatMap(Ref.get(refused), (refusal) =>
                    Effect.fail(
                      failure(
                        refusal === undefined
                          ? "task_not_cancellable"
                          : refusal.mode === "runtime"
                            ? "runtime_mode_escalation_denied"
                            : "interaction_mode_escalation_denied",
                        errorMessage(error),
                      ),
                    ),
                  ),
                ),
              );
            yield* disposeCompletionDelivery;
            return {
              taskId: current.taskId,
              status: "cancelled",
            } satisfies OrchestratorMcpTaskCancelResult;
          }
        }
        yield* assertStoppable(current.childThreadId);
        // Cancelling stops the child thread the way Stop does, including work that came
        // after a published result: follow-up runs, pull request watch wakes, and the
        // tasks it delegated. The published result stays terminal.
        const stopChild = Effect.gen(function* () {
          const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
          const reason = input.reason;
          yield* threadManagement
            .dispatch({
              type: "thread.stop",
              commandId,
              threadId: current.childThreadId,
              stopDelegatedTasks: false,
              ...(reason === undefined ? {} : { reason }),
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "task_not_cancellable",
                  `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
              ),
            );
          // A retry with the same clientRequestId repeats only the stops that failed.
          yield* threadManagement
            .stopDelegatedTasks({ threadId: current.childThreadId, commandId, reason })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "task_not_cancellable",
                  `Stopped delegated task ${input.taskId}, but not every task it delegated: ${errorMessage(error)}`,
                ),
              ),
            );
        });
        // Checked above; a user raising one of these threads meanwhile is
        // caught again under that thread's lock, which leaves it running.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const stopWithinLimit = stopChild.pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: parentProjection.thread.runtimeMode,
            interactionMode: parentProjection.thread.interactionMode,
            refused,
          }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail(
                refusal === undefined
                  ? error
                  : failure(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                    ),
              ),
            ),
          ),
        );
        if (isTerminalTaskStatus(current.status)) {
          yield* stopWithinLimit;
          yield* disposeCompletionDelivery;
          return {
            taskId: current.taskId,
            status: current.status,
          } satisfies OrchestratorMcpTaskCancelResult;
        }
        if (current.status === "paused") {
          yield* disposeCompletionDelivery;
          yield* stopWithinLimit;
          return {
            taskId: current.taskId,
            status: "cancelled",
          } satisfies OrchestratorMcpTaskCancelResult;
        }
        // A task waiting on its own delegates, a scheduled automatic provider retry, or a
        // completed run's provider-continuation grace has work to stop below it. One with
        // none (such as one awaiting a restart) keeps its delivery.
        const child = yield* loadRecords(
          current.childThreadId,
          ["runs", "messages", "subagents", "providerThreads"],
          { messageRoles: ["user"], unorderedMessages: true },
        );
        const hasScheduledAutomaticRetry = child.runs.some(
          (run) =>
            (run.status === "failed" || run.status === "cancelled") &&
            run.automaticProviderRetry?.status === "scheduled",
        );
        const task = parentProjection.subagents.find((task) => task.id === current.taskId);
        const progress = task === undefined ? undefined : delegatedTaskProgressForTask(child, task);
        const providerContinuationGrace =
          current.workState === "working" &&
          progress?.state === "result_available" &&
          progress.resultRun?.status === "completed";
        if (
          current.workState !== "waiting_for_children" &&
          ThreadManagementService.latestActiveRun(child) === undefined &&
          !hasScheduledAutomaticRetry &&
          !providerContinuationGrace
        ) {
          return yield* failure(
            "task_not_cancellable",
            `Delegated task ${input.taskId} is not running, so nothing was stopped. Check it with task_status.`,
          );
        }
        yield* stopWithinLimit;
        yield* disposeCompletionDelivery.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
              taskId: input.taskId,
              cause,
            }),
          ),
        );
        return {
          taskId: current.taskId,
          status: "cancel_requested",
        } satisfies OrchestratorMcpTaskCancelResult;
      }).pipe(Effect.map(withTaskReference)),
    createThreads: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits } = yield* loadCaller(scope);
        yield* refuseRestrictedCaller(
          threadManagement,
          parent?.thread,
          LINKED_CREATE_THREAD_DENIED,
        );
        let origin:
          | { threadId: ThreadId; runId: RunId; nodeId: NodeId; afterSequence: number }
          | undefined;
        if (parent !== undefined) {
          const parentRun = ThreadManagementService.latestActiveRun(parent);
          if (
            parentRun === undefined ||
            parentRun.rootNodeId === null ||
            parentRun.providerInstanceId !== scope.thread?.providerInstanceId
          ) {
            return yield* failure("parent_not_active", TURN_ENDED);
          }
          origin = {
            threadId: parent.thread.id,
            runId: parentRun.id,
            nodeId: parentRun.rootNodeId,
            afterSequence: yield* threadManagement
              .getThreadEventSequence(parent.thread.id)
              .pipe(Effect.mapError(threadManagementFailure)),
          };
        }
        for (const request of input.threads) {
          yield* resolveRuntimeMode(limits.runtimeMode, request.runtimeMode);
          yield* resolveInteractionMode(limits.interactionMode, request.interactionMode);
        }
        const projectId =
          parent === undefined && input.projectId === undefined
            ? (yield* managedFolders.ensureScratchProject.pipe(
                Effect.mapError((error) => failure("orchestration_error", error.message)),
              )).projectId
            : yield* resolveProjectTarget(parent, input.projectId);
        // A bot runs the user's chats in every project; other thread callers stay in their own.
        if (
          parent !== undefined &&
          projectId !== parent.thread.projectId &&
          !isBotThread(parent.thread.id)
        ) {
          return yield* failure(
            "invalid_request",
            "Omit projectId: a chat can only create chats in its own project.",
          );
        }
        // A bot's chats get their project's own workspace, never the bot's folder.
        const botCaller = parent !== undefined && isBotThread(parent.thread.id);
        const workspaceParent = botCaller ? undefined : parent;
        const project =
          parent === undefined || botCaller ? yield* requireProject(projectId) : undefined;
        const providers = yield* Effect.cached(loadProviders);
        const key = yield* requestKey(input.clientRequestId);
        // Every entry is checked before the first chat is made: one wrong model must not leave
        // the others running behind an error that never names them.
        const prepared = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const replay =
                input.clientRequestId !== undefined &&
                (yield* threadManagement.hasReceipt(commandId, { acceptedOnly: true }));
              const messageId = stableMessageId({ scope, requestKey: key, index });
              const replayed = replay
                ? yield* threadManagement
                    .getProjectThreadRecords({ projectId, threadId }, ["messages"], {
                      messageIds: [messageId],
                    })
                    .pipe(Effect.mapError(threadManagementFailure))
                : undefined;
              const sent = replayed?.messages.find((message) => message.id === messageId);
              if (sent !== undefined && sent.text !== request.prompt)
                return yield* failure(
                  "invalid_request",
                  `clientRequestId already created ${threadId} with another prompt, so nothing was created. Use a new one.`,
                );
              const existing = replayed?.thread;
              // A committed create keeps its selection even if the catalog or default changed.
              const loadedProviders = existing === undefined ? yield* providers : undefined;
              const target: ResolvedTarget & { readonly autoModel?: ThreadAutoModel } =
                existing === undefined
                  ? yield* resolveNewChatTarget({
                      projectId,
                      project,
                      parent,
                      prompt: request.prompt,
                      target: request.target,
                      providers: loadedProviders!,
                    })
                  : { modelSelection: existing.modelSelection, supportedRuntimeModes: undefined };
              const runtimeMode =
                existing?.runtimeMode ??
                (yield* resolveRuntimeMode(limits.runtimeMode, request.runtimeMode, target));
              const interactionMode =
                existing?.interactionMode ??
                (yield* resolveInteractionMode(limits.interactionMode, request.interactionMode));
              yield* assertTargetEnabledForProject(projectId, commandId, target);
              const title = threadTitle({
                parentTitle: parent?.thread.title ?? project?.title ?? "New",
                prompt: request.prompt,
                title: request.title,
                index,
              });
              return { threadId, commandId, replay, target, runtimeMode, interactionMode, title };
            }),
          { concurrency: 1 },
        );
        const made: ThreadId[] = [];
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const { threadId, commandId, replay, target, runtimeMode, interactionMode, title } =
                prepared[index]!;
              const createThread = Effect.gen(function* () {
                // A rejected create has a receipt too. Never claim a second folder.
                const hasReceipt =
                  replay ||
                  (input.clientRequestId !== undefined &&
                    (yield* threadManagement.hasReceipt(commandId)));
                const folder = hasReceipt
                  ? undefined
                  : Option.getOrUndefined(
                      yield* managedFolders.folderForThread({
                        projectId,
                        threadId,
                        text: request.prompt ?? title,
                        parentWorkspacePath: workspaceParent?.thread.worktreePath ?? null,
                      }),
                    );
                return yield* threadManagement.dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId,
                  title,
                  modelSelection: target.modelSelection,
                  ...(target.autoModel === undefined ? {} : { autoModel: target.autoModel }),
                  runtimeMode,
                  interactionMode,
                  branch: folder === undefined ? (workspaceParent?.thread.branch ?? null) : null,
                  worktreePath: folder ?? workspaceParent?.thread.worktreePath ?? null,
                  ...inheritedChatTools(
                    parent?.thread.toolOverrides,
                    parent?.thread.projectId === projectId,
                  ),
                  ...(folder === undefined ? {} : { managedScratchFolder: folder }),
                });
              });
              const { sequence, storedEvents } = yield* createThread.pipe(
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
              made.push(threadId);
              const createdEvent = storedEvents.find(
                ({ event }) => event.type === "thread.created",
              );
              const selection =
                createdEvent?.event.type === "thread.created"
                  ? createdEvent.event.payload.modelSelection
                  : target.modelSelection;
              const messageId = stableMessageId({ scope, requestKey: key, index });
              if (request.prompt !== undefined) {
                const start = threadManagement
                  .dispatch({
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "dispatch-thread",
                      index,
                    }),
                    threadId,
                    ...(origin === undefined ? {} : { senderThreadId: origin.threadId }),
                    messageId,
                    text: request.prompt,
                    attachments: [],
                    modelSelection: selection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      failure(
                        "orchestration_error",
                        `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                      ),
                    ),
                  );
                yield* start.pipe(Effect.provideService(DispatchModeLimit, limits));
              }
              const projection = yield* loadRecords(threadId, ["runs"]);
              const run = projection.runs.find(
                (candidate) => candidate.userMessageId === messageId,
              );
              if (origin !== undefined) {
                yield* threadManagement
                  .dispatch({
                    type: "thread.created.record",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "record-created-thread",
                      index,
                    }),
                    parentThreadId: origin.threadId,
                    parentRunId: origin.runId,
                    parentNodeId: origin.nodeId,
                    targetThreadId: threadId,
                    targetRunId: run?.id ?? null,
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      failure(
                        "orchestration_error",
                        `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                      ),
                    ),
                  );
              }
              return {
                threadId,
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource:
                  projection.thread.creationSource === "workflows"
                    ? "server"
                    : projection.thread.creationSource,
                ...(target.notice || request.prompt === undefined
                  ? {
                      notice: [
                        target.notice,
                        request.prompt === undefined
                          ? "Empty: it runs once you send it a message."
                          : undefined,
                      ]
                        .filter(Boolean)
                        .join(" "),
                    }
                  : {}),
                providerInstanceId: selection.instanceId,
                model: selection.model,
                afterSequence: origin?.afterSequence ?? sequence,
              } satisfies Omit<OrchestratorMcpCreatedThread, "startup"> & { afterSequence: number };
            }),
          { concurrency: 1 },
        ).pipe(
          Effect.mapError((error) =>
            made.length === 0
              ? error
              : failure(
                  error.code,
                  `${error.message} Already created: ${made.join(", ")}. Don't create ${made.length === 1 ? "it" : "them"} again.`,
                ),
          ),
        );
        return { created, origin, key };
      }).pipe(
        // Check a retry only after the whole batch and its first messages have committed.
        // Provider startup can take seconds and does not need to hold the key.
        (create) =>
          input.clientRequestId === undefined
            ? create
            : createThreadLock.withLock(
                stableCommandId({
                  scope,
                  requestKey: input.clientRequestId,
                  operation: "create-thread",
                }),
                create,
              ),
        Effect.flatMap(({ created, origin, key }) =>
          Effect.forEach(
            created,
            ({ afterSequence, ...thread }, index) =>
              Effect.gen(function* () {
                const startup = yield* threadManagement
                  .waitForThreadStartup({
                    threadId: thread.threadId,
                    runId: thread.runId,
                    afterSequence,
                  })
                  // The chats run by now: an error would hide them and have them made again.
                  .pipe(Effect.orElseSucceed(() => ({ startup: "still starting" as const })));
                if (origin !== undefined) {
                  yield* threadManagement
                    .dispatch({
                      type: "thread.created.report",
                      commandId: stableCommandId({
                        scope,
                        requestKey: key,
                        operation: "report-created-thread",
                        index,
                      }),
                      threadId: thread.threadId,
                      startup: startup.startup,
                    })
                    .pipe(Effect.ignore({ log: true }));
                }
                return { ...thread, ...startup } satisfies OrchestratorMcpCreatedThread;
              }),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((threads) => ({ threads })),
      ),
    listThreads: (scope, input) =>
      Effect.gen(function* () {
        const { parent } = yield* loadCaller(scope);
        const projectId = yield* resolveProjectTarget(parent, input.projectId);
        const includeDetails = input.includeDetails ?? scope.thread === undefined;
        const projectThreads = yield* threadManagement
          .listProjectThreads({
            projectId,
            includeSubagents: input.includeSubagents !== false,
            skipItemCounts: !includeDetails,
          })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`),
            ),
          );
        // A linked chat (and its bound descendants) only lists chats in its own tree
        // (plus a directly linked chat's own local link peers); other chats list everything.
        const listed = new Map(projectThreads.map((thread) => [thread.id, thread]));
        const access = yield* callerThreadAccess(threadManagement, parent?.thread);
        const visibleThreads = access.restricted
          ? (yield* Effect.forEach(projectThreads, (thread) =>
              isTargetAllowedForCaller(
                threadManagement,
                access,
                parent?.thread,
                thread.id,
                thread,
                listed,
              ).pipe(Effect.map((allowed) => (allowed ? thread : undefined))),
            )).filter((thread): thread is (typeof projectThreads)[number] => thread !== undefined)
          : projectThreads;
        // An empty list for a project that does not exist reads as "no chats there".
        if (
          input.projectId !== undefined &&
          projectThreads.length === 0 &&
          !access.restricted &&
          Option.isNone(yield* projects.getById(projectId).pipe(Effect.orElseSucceed(Option.none)))
        )
          return yield* failure(
            "invalid_request",
            "Unknown project. Omit projectId for this chat's project, or call t3_project_list.",
          );
        const nowMs = yield* Clock.currentTimeMillis;
        const page = threadListPage(visibleThreads, input, nowMs, includeDetails);
        // Every tool takes the task handle where a thread id goes, and it is the name its lead has.
        const caller = parent?.thread.id;
        const own =
          caller !== undefined && page.threads.some((row) => row.parentThreadId === caller)
            ? yield* threadManagement.getOwnSubagentIds(caller).pipe(Effect.orElseSucceed(() => []))
            : [];
        const handles = new Map(own.map((task) => [task.childThreadId, taskReference(task.id)]));
        const list = {
          ...page,
          threads: page.threads.map((row) => {
            const taskId = handles.get(row.threadId);
            return taskId === undefined ? row : { taskId, ...row };
          }),
        };
        const linkedChats = linksOf(parent?.thread)
          .filter(isRemoteLink)
          .filter((link) => link.remote.state === "active")
          .map((link) => ({
            threadId: remoteLinkAddress(link.id),
            title: linkPeerTitle(link.remote.peerName),
          }));
        return {
          ...list,
          projectId,
          currentThreadId: parent?.thread.id ?? null,
          ...(linkedChats.length === 0 ? {} : { linkedChats }),
        } satisfies OrchestratorMcpThreadListResult;
      }),
    readThread: (scope, input) =>
      Effect.gen(function* () {
        if (input.textOffset !== undefined && input.itemId === undefined)
          return yield* failure(
            "invalid_request",
            "Pass itemId with textOffset to continue that item.",
          );
        if (input.itemId !== undefined && input.afterPosition !== undefined)
          return yield* failure(
            "invalid_request",
            "Use itemId for one item or afterPosition for the next page.",
          );
        // Reject conflicts before spending an Overview page or contacting another computer.
        const onlyUser = input.view === "user";
        if (
          onlyUser &&
          (input.afterPosition !== undefined ||
            input.fromEnd === false ||
            input.itemId !== undefined)
        )
          return yield* failure(
            "invalid_request",
            "For user messages page back with beforePosition, or omit view to read one item.",
          );
        const query = input.query?.trim();
        if (query === "")
          return yield* failure("invalid_request", "Send search words or omit query.");
        const backwardPage = input.fromEnd === true || input.beforePosition !== undefined;
        if (input.afterPosition !== undefined && (backwardPage || query !== undefined))
          return yield* failure(
            "invalid_request",
            query !== undefined
              ? "Replace afterPosition with beforePosition to page search results."
              : input.fromEnd === true
                ? "Omit fromEnd when paging forward with afterPosition."
                : "Send afterPosition to read forward or beforePosition to read back.",
          );
        if (input.itemId !== undefined && (backwardPage || query !== undefined))
          return yield* failure(
            "invalid_request",
            "For one item, send itemId without query, beforePosition or fromEnd.",
          );
        if (scope.thread !== undefined && isOverviewThreadId(scope.thread.threadId)) {
          const runId = yield* activeCallerRunId(scope);
          if (runId === undefined)
            return yield* failure("invalid_request", "Overview has no active question.");
          const previous = overviewReadCounts.get(scope.thread);
          const count = previous?.runId === runId ? previous.count : 0;
          if (count >= 3)
            return yield* failure(
              "invalid_request",
              "Overview has read three pages. Answer from what you found.",
            );
          overviewReadCounts.set(scope.thread, { runId, count: count + 1 });
          input = {
            ...input,
            limit: Math.min(input.limit ?? 4, 4),
            maxCharsPerItem: Math.min(input.maxCharsPerItem ?? 800, 800),
            runLimit: 0,
            ...(input.itemId === undefined && input.afterPosition === undefined
              ? { fromEnd: true }
              : {}),
          };
        }
        const runLimit = input.runLimit ?? (onlyUser ? 0 : DEFAULT_THREAD_RUN_LIMIT);
        const { parent, target, shell } = yield* loadReadableThread(
          scope,
          input.threadId,
          runLimit,
        );
        const view = input.view === "activity" ? "activity" : "messages";
        // Agents read the newest items unless they ask for the start; clients (the CLI) page forward.
        const fromEnd =
          input.fromEnd ??
          (scope.thread !== undefined &&
          input.afterPosition === undefined &&
          input.itemId === undefined &&
          input.query === undefined
            ? true
            : undefined);
        const backwards = fromEnd === true || input.beforePosition !== undefined;
        // Reuse the bounded search path for feedback. An empty list matches
        // any human message and, like search, never acknowledges a child result.
        const words = query?.toLowerCase().split(/\s+/u) ?? (onlyUser ? [] : undefined);
        const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
        const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
        const snippets = new Map<number, string>();
        let timeline: ProjectionTimelinePage;
        let paging: Pick<
          OrchestratorMcpThreadReadResult,
          "nextPosition" | "hasMore" | "prevPosition" | "search"
        >;
        if (words === undefined) {
          const page = (itemId = input.itemId) =>
            threadManagement
              .getTimelinePage(target.thread.id, {
                afterPosition: input.afterPosition ?? -1,
                limit,
                view,
                ...(fromEnd === undefined ? {} : { fromEnd }),
                ...(input.beforePosition === undefined
                  ? {}
                  : { beforePosition: input.beforePosition }),
                ...(itemId === undefined ? {} : { itemId }),
              })
              .pipe(Effect.mapError(threadManagementFailure));
          timeline = yield* page();
          if (input.itemId !== undefined && timeline.items.length === 0) {
            const itemId = yield* messageItemId(target.thread.id, input.itemId);
            if (itemId !== undefined) timeline = yield* page(itemId);
          }
          paging = {
            nextPosition: timeline.items.at(-1)?.position ?? null,
            hasMore: timeline.hasMore,
            ...(backwards
              ? { prevPosition: timeline.hasMore ? (timeline.items[0]?.position ?? null) : null }
              : {}),
          };
        } else {
          // Hydrate batches through the normal visibility/fork-aware read path.
          const matches: Array<ProjectionTimelinePage["items"][number]> = [];
          let beforePosition = input.beforePosition;
          let scannedItems = 0;
          let totalItems = 0;
          let hasMore = false;
          let extraMatch = false;
          let batchSize = THREAD_SEARCH_FIRST_BATCH;
          const startedAt = yield* Clock.currentTimeMillis;
          do {
            const batch = yield* threadManagement
              .getTimelinePage(target.thread.id, {
                fromEnd: true,
                ...(beforePosition === undefined ? {} : { beforePosition }),
                limit: batchSize,
                view,
              })
              .pipe(Effect.mapError(threadManagementFailure));
            batchSize = Math.min(THREAD_SEARCH_MAX_BATCH, batchSize * 2);
            totalItems = batch.totalItems;
            hasMore = batch.hasMore;
            for (let index = batch.items.length - 1; index >= 0; index--) {
              const row = batch.items[index]!;
              scannedItems++;
              beforePosition = row.position;
              if (
                onlyUser &&
                (row.item.type !== "user_message" ||
                  row.item.createdBy !== "user" ||
                  row.item.creationSource === "server" ||
                  row.item.creationSource === "provider")
              )
                continue;
              const text: string = !words.length
                ? ""
                : [row.item.title, turnItemText(row.item)]
                    .filter((part) => part !== null)
                    .join("\n");
              const lower: string = text.toLowerCase();
              if (!words.every((word) => lower.includes(word))) continue;
              if (matches.length === limit) {
                extraMatch = true;
                hasMore = true;
                break;
              }
              matches.push(row);
              if (!words.length) continue;
              const matchOffset = Math.min(...words.map((word) => lower.indexOf(word)));
              const start = characterBoundary(text, Math.max(0, matchOffset - 80));
              const end = characterBoundary(text, start + 240);
              snippets.set(
                row.position,
                `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
              );
            }
          } while (
            hasMore &&
            !extraMatch &&
            (scannedItems < THREAD_SEARCH_MIN_ITEMS ||
              (yield* Clock.currentTimeMillis) - startedAt < THREAD_SEARCH_BUDGET_MS)
          );
          timeline = { items: matches, totalItems, hasMore };
          paging = {
            nextPosition: null,
            hasMore,
            prevPosition: hasMore
              ? ((extraMatch ? matches.at(-1)?.position : beforePosition) ?? null)
              : null,
            search: {
              scannedItems,
              // The time budget ran out before the thread start; continue from prevPosition.
              scanLimitReached: hasMore && !extraMatch,
              hasMoreMatches: extraMatch ? true : hasMore ? null : false,
            },
          };
        }
        const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
        for (const row of timeline.items) {
          if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
          const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
          ids.push(row.item.messageId);
          messageIdsByThread.set(row.sourceThreadId, ids);
        }
        const sourceMessages = yield* Effect.forEach(
          [...messageIdsByThread],
          ([threadId, messageIds]) =>
            threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
              Effect.map((records) => [threadId, records.messages] as const),
              Effect.mapError(threadManagementFailure),
            ),
          { concurrency: 1 },
        );
        const messagesByThreadId = new Map(sourceMessages);
        const thread = threadDetail(
          target,
          timeline.totalItems,
          shell,
          yield* Clock.currentTimeMillis,
        );
        const recentRuns = target.runs
          .toSorted((left, right) => right.ordinal - left.ordinal)
          .slice(0, runLimit)
          .map(threadRun);
        const allItems = timeline.items.map((row) =>
          timelineItem({
            // An item read back by its id, as a handoff asks, says where its files are saved.
            row:
              input.itemId === undefined || Option.isNone(config)
                ? row
                : { ...row, item: withAttachmentPaths(row.item, config.value.attachmentsDir) },
            threadId: target.thread.id,
            maxChars,
            messagesByThreadId,
            ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
            ...(snippets.has(row.position) ? { snippet: snippets.get(row.position)! } : {}),
          }),
        );
        // Keep the end of the page the caller reads toward, and at least one item. Search
        // matches are already newest first; a backward page is in position order.
        const keepEnd = backwards && words === undefined;
        let size = encodeJsonText({ thread, recentRuns }).length;
        let kept = 0;
        for (const item of keepEnd ? allItems.toReversed() : allItems) {
          size += encodeJsonText(item).length + 1;
          if (kept > 0 && size > THREAD_READ_BUDGET_CHARS) break;
          kept++;
        }
        const start = keepEnd ? allItems.length - kept : 0;
        const items = allItems.slice(start, start + kept);
        const page = timeline.items.slice(start, start + kept);
        if (kept < allItems.length) {
          paging =
            words !== undefined
              ? {
                  ...paging,
                  hasMore: true,
                  prevPosition: page.at(-1)?.position ?? null,
                  ...(paging.search === undefined
                    ? {}
                    : { search: { ...paging.search, hasMoreMatches: true } }),
                }
              : keepEnd
                ? { ...paging, hasMore: true, prevPosition: page[0]?.position ?? null }
                : { ...paging, hasMore: true, nextPosition: page.at(-1)?.position ?? null };
        }
        const returnedRunIds = new Set(
          page
            .filter((row) => row.sourceThreadId === target.thread.id)
            .map((row) => row.item.runId),
        );
        // Only the caller's own subagent has a result to acknowledge.
        const parentRecords =
          parent === undefined || !isLocalSubagentOf(target.thread, parent.thread.id)
            ? undefined
            : yield* threadManagement
                .getThreadRecords(parent.thread.id, ["subagents", "contextTransfers"], {
                  subagentChildThreadId: target.thread.id,
                  incomingContextTransferSourceThreadId: target.thread.id,
                })
                .pipe(Effect.mapError(threadManagementFailure));
        const tasks =
          parentRecords === undefined
            ? []
            : directAppOwnedChildTasks(parentRecords, target, returnedRunIds);
        if (
          parentRecords !== undefined &&
          scope.thread !== undefined &&
          tasks.length > 0 &&
          words === undefined &&
          (input.textOffset ?? 0) === 0
        ) {
          for (const task of tasks) {
            const transfer = taskResultTransfer(parentRecords, target, task);
            const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
            const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
            const resultRecords = yield* threadManagement
              .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
                messageRoles: ["assistant"],
                messageRunIds: resultRunIds,
                turnItemRunIds: resultRunIds,
                turnItemTypes: ["assistant_message", "proposed_plan", "error"],
              })
              .pipe(Effect.mapError(threadManagementFailure));
            const resultRun = target.runs.find((run) => run.id === resultRunId);
            const earlierRunIds =
              resultRun === undefined
                ? []
                : delegatedTaskEarlierRuns(resultRun, {
                    runs: delegatedTaskRuns(target, task),
                    messages: target.messages,
                  }).map((run) => run.id);
            const earlierRecords =
              earlierRunIds.length === 0
                ? { messages: [], turnItems: [] }
                : yield* threadManagement
                    .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
                      messageRoles: ["assistant"],
                      messageRunIds: earlierRunIds,
                      turnItemRunIds: earlierRunIds,
                      turnItemTypes: ["assistant_message", "proposed_plan"],
                    })
                    .pipe(Effect.mapError(threadManagementFailure));
            if (
              pageIncludesTerminalTaskResult({
                parent: parentRecords,
                page,
                task,
                target: {
                  ...target,
                  messages: [
                    ...target.messages,
                    ...resultRecords.messages,
                    ...earlierRecords.messages,
                  ],
                  turnItems: [...resultRecords.turnItems, ...earlierRecords.turnItems],
                },
                maxChars,
              })
            ) {
              yield* readTask(
                scope as McpThreadInvocationScope,
                task.id,
                false,
                true,
                "thread-read-acknowledge",
              );
            }
          }
        }
        return {
          thread,
          recentRuns,
          items,
          ...paging,
        } satisfies OrchestratorMcpThreadReadResult;
      }),
    sendToThread: (scope, input) =>
      Effect.gen(function* () {
        const attached = yield* ownerAttachedTo(scope, input.threadId);
        if (attached !== undefined) return yield* sendToAttachedChat(scope, input, attached);
        const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, true);
        yield* assertLiveCallerForOtherThread(scope, parent, target);
        yield* assertTargetWithinLimits(limits, target.thread);
        if (Option.isSome(fileSystem) && target.thread.worktreePath !== null) {
          const worktreeExists = yield* fileSystem.value
            .exists(target.thread.worktreePath)
            .pipe(Effect.orElseSucceed(() => true));
          if (!worktreeExists) {
            const project = yield* projects.getById(target.thread.projectId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
              Effect.catchDefect(() => Effect.succeed(undefined)),
            );
            const repoExists =
              project !== undefined &&
              (yield* fileSystem.value
                .exists(project.workspaceRoot)
                .pipe(Effect.orElseSucceed(() => false)));
            if (repoExists) {
              const noun = isLeadManagedTask(target.thread) ? "subagent" : "thread";
              const followUpHint = isLeadManagedTask(target.thread)
                ? " Start a new subagent with delegate_task instead."
                : "";
              if (target.thread.branch === null) {
                return yield* failure(
                  "invalid_request",
                  `This ${noun}'s worktree (${target.thread.worktreePath}) no longer exists.${followUpHint}`,
                );
              }
              const localBranchState = yield* gitDriver
                .execute({
                  operation: "OrchestratorMcpService.checkLocalBranch",
                  cwd: project.workspaceRoot,
                  args: ["show-ref", "--verify", "--quiet", `refs/heads/${target.thread.branch}`],
                  allowNonZeroExit: true,
                  timeoutMs: 5_000,
                })
                .pipe(
                  Effect.map((result) =>
                    result.exitCode === 0
                      ? ("present" as const)
                      : result.exitCode === 1
                        ? ("missing" as const)
                        : ("unknown" as const),
                  ),
                  Effect.catch(() => Effect.succeed("unknown" as const)),
                  Effect.catchDefect(() => Effect.succeed("unknown" as const)),
                );
              if (localBranchState === "missing") {
                const suffix = `/${target.thread.branch}`;
                const canRecreateFromRemote = yield* gitDriver
                  .execute({
                    operation: "OrchestratorMcpService.checkRemoteBranch",
                    cwd: project.workspaceRoot,
                    args: [
                      "for-each-ref",
                      "--format=%(refname)",
                      `refs/remotes/*/${target.thread.branch}`,
                    ],
                    allowNonZeroExit: true,
                    timeoutMs: 5_000,
                  })
                  .pipe(
                    Effect.map((result) => {
                      if (result.exitCode !== 0) return true;
                      const matchingRemotes = result.stdout.split(/\r?\n/u).filter((line) => {
                        if (!line.startsWith("refs/remotes/") || !line.endsWith(suffix)) {
                          return false;
                        }
                        const remoteName = line.slice(
                          "refs/remotes/".length,
                          line.length - suffix.length,
                        );
                        return remoteName.length > 0 && !remoteName.includes("/");
                      });
                      return matchingRemotes.length === 1;
                    }),
                    Effect.catch(() => Effect.succeed(true)),
                    Effect.catchDefect(() => Effect.succeed(true)),
                  );
                if (!canRecreateFromRemote) {
                  return yield* failure(
                    "invalid_request",
                    `This ${noun}'s worktree (${target.thread.worktreePath}) no longer exists and its branch ${target.thread.branch} is gone.${followUpHint}`,
                  );
                }
              }
            }
          }
        }

        const mode = input.mode ?? "auto";
        const key = yield* requestKey(input.clientRequestId);
        const messageId = stableOperationMessageId({
          scope,
          requestKey: key,
          operation: "thread-send",
        });
        const heldResult = {
          threadId: target.thread.id,
          messageId,
          runId: null,
          status: null,
          delivery: "held",
          notice: `${heldNotice(input.message)} Queue mode sends now.`,
        } satisfies OrchestratorMcpThreadSendResult;
        const targetId = target.thread.id;
        const localSubagentParentNote =
          parent !== undefined &&
          mode === "auto" &&
          !input.attachmentPaths?.length &&
          isLocalSubagentOf(parent.thread, targetId);
        // The caller's own link to the target, never one the target holds with someone else.
        const callerLink =
          parent === undefined ? undefined : sharedLink(parent.thread, target.thread);
        const linkedPeer =
          parent !== undefined && callerLink !== undefined
            ? {
                linkId: callerLink.id,
                title: linkPeerTitle(parent.thread.title),
                providerInstanceId: parent.thread.providerInstanceId,
              }
            : undefined;
        if (linkedPeer !== undefined && input.attachmentPaths?.length)
          return yield* failure("capability_denied", LINK_PEER_TEXT_ONLY);
        // Restart would interrupt the peer's turn, which a link never allows.
        if (linkedPeer !== undefined && mode === "restart")
          return yield* failure("capability_denied", LINK_PEER_RESTART_DENIED);
        const notifySenderOnCompletion =
          parent !== undefined &&
          parent.thread.id !== targetId &&
          (parent.thread.lineage.parentEnvironmentId !== undefined ||
            parent.thread.lineage.parentThreadId !== targetId) &&
          !isLocalSubagentOf(target.thread, parent.thread.id);
        const receipt =
          input.clientRequestId === undefined
            ? undefined
            : {
                namespace: scope.requestNamespace,
                targetId,
                textDigest: yield* noteDigest(input.message),
              };
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-send" });
        return yield* sendCommandLock.withLock(
          commandId,
          Effect.gen(function* () {
            if (receipt !== undefined) {
              const retry = yield* checkHeldRetry(messageId, receipt, heldResult, input.message);
              if (retry) return retry;
            }
            if (
              parent !== undefined &&
              shouldHoldForParent({
                mode,
                caller: parent,
                target,
                attachmentPaths: input.attachmentPaths,
              }) &&
              (receipt === undefined || !(yield* alreadyDispatched(targetId, commandId)))
            ) {
              yield* holdForParent(targetId, {
                projectId: target.thread.projectId,
                senderThreadId: parent.thread.id,
                senderTitle: parent.thread.title,
                messageId,
                commandId,
                text: input.message,
                ...(receipt === undefined ? {} : { receipt }),
              });
              return heldResult;
            }
            const alreadyAcceptedBefore =
              input.clientRequestId === undefined
                ? false
                : yield* threadManagement.hasReceipt(commandId, {
                    acceptedOnly: true,
                    threadId: targetId,
                  });
            if (
              input.clientRequestId !== undefined &&
              !alreadyAcceptedBefore &&
              (yield* threadManagement.hasReceipt(commandId, { acceptedOnly: true }))
            ) {
              return yield* failure("invalid_request", REUSED_SEND_KEY);
            }
            const result = yield* withLocalAttachments(
              input.attachmentPaths,
              parent,
              targetId,
              {
                commandId,
                threadId: targetId,
                type: "message.dispatch",
              },
              (attachments) => {
                const send = (sendMode: typeof mode) =>
                  threadManagement.sendToThread({
                    projectId: target.thread.projectId,
                    commandId,
                    threadId: target.thread.id,
                    ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
                    ...(notifySenderOnCompletion && { notifySenderOnCompletion: true }),
                    ...(linkedPeer === undefined ? {} : { linkedPeer }),
                    messageId,
                    text: input.message,
                    attachments,
                    mode: sendMode,
                    createdBy: "agent",
                    creationSource: "mcp",
                  });
                return send(mode)
                  .pipe(
                    // A turn that ended before the steer arrived still gets the message,
                    // as a new turn; `delivery: "started"` tells the caller.
                    Effect.catchTags({
                      ThreadManagementNoSteerableRunError: (error) =>
                        error.mode === "steer" ? send("auto") : Effect.fail(error),
                    }),
                  )
                  .pipe(
                    Effect.catch((error) =>
                      sendFailure(
                        threadManagement,
                        commandId,
                        error,
                        isThreadManagementError(error)
                          ? threadManagementFailure(error)
                          : error._tag === "OrchestratorSteerBlockedByQuestionError"
                            ? failure("thread_not_sendable", error.message)
                            : failure(
                                "orchestration_error",
                                `Unable to send to thread ${target.thread.id}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                              ),
                        {
                          threadId: targetId,
                          alreadyAcceptedBefore,
                          retryWith:
                            input.clientRequestId === undefined
                              ? `clientRequestId "${key}"`
                              : "the same clientRequestId",
                        },
                      ),
                    ),
                  );
              },
            );
            // A used key replays its first message.
            if (input.clientRequestId !== undefined && result.message.text !== input.message)
              return yield* failure("invalid_request", REUSED_SEND_KEY);
            const run =
              result.run.delegatedTaskId === undefined
                ? { runId: result.run.id }
                : { taskId: taskReference(result.run.delegatedTaskId) };
            if (receipt !== undefined && localSubagentParentNote) {
              recordAcceptedHeldReceipt(receipt.namespace, messageId, {
                ...receipt,
                direct: { ...run, delivery: result.delivery },
              });
            }
            const notice = [
              result.queueNotice,
              result.message.linkedPeer !== undefined
                ? LINK_PEER_REPLY_NOTICE
                : result.message.notifySenderOnCompletion
                  ? "You’ll wake when this run ends."
                  : undefined,
            ]
              .filter(Boolean)
              .join(" ");
            return {
              threadId: target.thread.id,
              messageId,
              ...(notice ? { notice } : {}),
              ...run,
              status: result.run.status,
              delivery: result.delivery,
            } satisfies OrchestratorMcpThreadSendResult;
          }),
        );
      }),
    waitForThread: (scope, input) =>
      Effect.gen(function* () {
        const callStartedAtMs = yield* Clock.currentTimeMillis;
        const steer = yield* captureCallerSteer(scope).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        );
        const recheckWaitCaller = (targetId?: ThreadId) =>
          scope.thread === undefined || targetId === scope.thread.threadId
            ? Effect.void
            : Effect.gen(function* () {
                const caller = yield* threadManagement
                  .getThreadShell(scope.thread!.threadId)
                  .pipe(Effect.mapError(threadManagementFailure));
                if (caller === null || caller.deletedAt !== null) {
                  return yield* failure("thread_not_found", "The calling thread was not found.");
                }
                if (targetId === undefined) {
                  yield* refuseRestrictedCaller(threadManagement, caller);
                  return;
                }
                yield* refuseLinkedSubagentPeer(threadManagement, caller, targetId);
                yield* refuseOutsideLinkedTree(threadManagement, caller, targetId);
              });
        const maxWaitMs = yield* callerMaxWaitTimeoutMs(scope);
        const requestedTimeoutMs = Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
        const { parent, target } = yield* loadScopedThread(scope, input.threadId);
        const selectedRunId =
          input.runId ??
          ThreadManagementService.latestRun(
            yield* threadManagement
              .getProjectThreadRecords(
                { projectId: target.thread.projectId, threadId: target.thread.id },
                ["runs"],
                { runsFrom: "latest" },
              )
              .pipe(Effect.mapError(threadManagementFailure)),
          )?.id;
        const localBudget = yield* resolveWaitBudget({
          callStartedAtMs,
          requestedTimeoutMs,
          maxWaitMs,
        });
        const waitUpTo = (timeoutMs: number) =>
          threadManagement
            .waitForThread({
              projectId: target.thread.projectId,
              threadId: target.thread.id,
              ...(selectedRunId === undefined ? {} : { runId: selectedRunId }),
              timeoutMs,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        // A cut run that goes on by itself has not ended.
        const waitStatus = ({
          run,
          timedOut,
        }: ThreadManagementService.ThreadManagementWaitResult) =>
          run === null
            ? "idle"
            : timedOut && ThreadManagementService.isTerminalRunStatus(run.status)
              ? "waiting"
              : runOutcome(run);
        const waited = yield* raceWithSteer(waitUpTo(Math.max(1, localBudget.timeoutMs)), steer);
        yield* recheckWaitCaller(target.thread.id);
        if (Option.isSome(waited)) {
          const result = waited.value;
          return {
            threadId: target.thread.id,
            runId: result.run?.id ?? null,
            status: waitStatus(result),
            timedOut: result.timedOut,
            ...(result.timedOut && localBudget.cappedByAgentLimit
              ? { notice: agentWaitLimitNotice(localBudget.limitMs) }
              : {}),
          } satisfies OrchestratorMcpThreadWaitResult;
        }
        const current = yield* waitUpTo(1);
        const run = current.run ?? undefined;
        if (parent !== undefined && scope.thread !== undefined) {
          const { subagents } = yield* threadManagement
            .getThreadRecords(parent.thread.id, ["subagents"], {
              subagentChildThreadId: target.thread.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const tasks = subagents.filter(
            (task) =>
              task.origin === "app_owned" &&
              task.childThreadId === target.thread.id &&
              (run?.delegatedTaskId === undefined || task.id === run.delegatedTaskId),
          );
          for (const task of tasks) {
            if (task.completionWake === "always") continue;
            yield* upgradeTaskWake(
              scope as McpThreadInvocationScope,
              task.id,
              yield* requestKey(undefined),
              "thread-wait-wake-policy",
            );
          }
          // Arbitrary thread waits have no delegated-task delivery to upgrade.
          if (
            tasks.length === 0 &&
            run !== undefined &&
            current.timedOut &&
            target.thread.id !== scope.thread.threadId
          ) {
            yield* wakeAfterThread({
              callerThreadId: scope.thread.threadId,
              projectId: target.thread.projectId,
              threadId: target.thread.id,
              runId: run.id,
            });
          }
        }
        return {
          threadId: target.thread.id,
          runId: run?.id ?? null,
          status: waitStatus(current),
          timedOut: false,
          notice: STEER_NOTICE,
        } satisfies OrchestratorMcpThreadWaitResult;
      }),
    interruptThread: (scope, input) =>
      Effect.gen(function* () {
        const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId);
        yield* assertLiveCallerForOtherThread(scope, parent, target);
        // Stopping another thread's work is a write: it must run within the caller's modes.
        yield* assertTargetWithinLimits(limits, target.thread);
        const key = yield* requestKey(input.clientRequestId);
        const result = yield* threadManagement
          .interruptThread({
            projectId: target.thread.projectId,
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "thread-interrupt",
            }),
            threadId: target.thread.id,
            ...(input.runId === undefined ? {} : { runId: input.runId }),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          })
          .pipe(
            Effect.mapError((error) =>
              isThreadManagementError(error)
                ? threadManagementFailure(error)
                : failure(
                    "orchestration_error",
                    `Unable to interrupt thread ${target.thread.id}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
            ),
          );
        if (result.type === "no_active_run") {
          return {
            threadId: target.thread.id,
            runId: null,
            status: "no_active_run",
          } satisfies OrchestratorMcpThreadInterruptResult;
        }
        return {
          threadId: target.thread.id,
          runId: result.run.id,
          status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }),

    council: (
      callerScope,
      input,
    ): Effect.Effect<OrchestratorMcpCouncilResult, OrchestratorMcpFailure> =>
      Effect.gen(function* () {
        const callStartedAtMs = yield* Clock.currentTimeMillis;
        const signal = yield* captureCallerSteer(callerScope).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        );
        let steered = false;
        const steer = signal.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              steered = true;
            }),
          ),
        );
        const task = councilBrief(input);
        const unnamed = input.members.find(
          (member) => member.providerInstanceId === undefined && !AutoModel.asksForAuto(member),
        );
        if (unnamed !== undefined)
          return yield* failure(
            "invalid_request",
            `Give providerInstanceId with the model "${unnamed.model}".`,
          );
        const autoWithout = yield* councilAutoWithout(callerScope, task, input.members);
        const maxWaitMs = yield* callerMaxWaitTimeoutMs(callerScope);
        const requestedTimeoutMs = Math.max(1, input.timeoutMs ?? COUNCIL_DEFAULT_TIMEOUT_MS);
        const councilDeadlineMs =
          maxWaitMs < MAX_WAIT_TIMEOUT_MS ? callStartedAtMs + maxWaitMs : undefined;
        const key = input.clientRequestId;
        const memberKey = Effect.fnUntraced(function* (index: number) {
          if (key === undefined) return undefined;
          const suffix = `:council-${index + 1}`;
          if (key.length <= 240) return key + suffix;
          // Older calls kept only the first 240 characters. Replay their receipts when present.
          const legacy = key.slice(0, 240) + suffix;
          const hasMember = (requestKey: string) =>
            threadManagement.hasReceipt(
              stableCommandId({ scope: callerScope, operation: "delegate-task", requestKey }),
            );
          // 241 characters keeps this outside the old key space and leaves room for the suffix.
          const current = key.slice(0, 225) + taskReference(encodeRequestPart(key)) + suffix;
          return (yield* hasMember(legacy)) && !(yield* hasMember(current)) ? legacy : current;
        });
        // A cancelled council has not returned any of its early answers.
        // Retain the exact observations, without re-reading a later follow-up.
        const accepted: Array<NodeId | undefined> = [];
        const acknowledgements: Array<TaskAcknowledgement | undefined> = [];
        // Each member resolves its model just once, with the usual receipt check on retries.
        // A refusal before the last one is ready interrupts the others before any dispatch.
        const allReady = yield* Deferred.make<void>();
        let remaining = input.members.length;
        const ready = Effect.gen(function* () {
          if (--remaining === 0) yield* Deferred.succeed(allReady, undefined);
          else yield* Deferred.await(allReady);
        });
        const answers = yield* Effect.forEach(
          input.members,
          (member, index) =>
            Effect.gen(function* () {
              const clientRequestId = yield* memberKey(index);
              return yield* service.delegateTask(
                callerScope,
                {
                  task,
                  target: member,
                  teamBoard: false,
                  title: `Council: ${AutoModel.asksForAuto(member) ? `member ${index + 1}` : member.model}`,
                  mode: "wait",
                  timeoutMs: requestedTimeoutMs,
                  ...(clientRequestId === undefined ? {} : { clientRequestId }),
                },
                undefined,
                steer,
                councilDeadlineMs,
                (acknowledge) => {
                  acknowledgements[index] = acknowledge;
                },
                {
                  autoWithout: autoWithout[index],
                  ready,
                  accepted: (id) => {
                    accepted[index] = taskReference(id);
                  },
                },
              );
            }).pipe(
              Effect.map(councilAnswer),
              Effect.catch((error) => {
                if (remaining > 0)
                  return Effect.fail(
                    error.code === "model_unavailable"
                      ? failure(
                          error.code,
                          `Choose an available model for council member ${index + 1} from orchestrator_capabilities.`,
                        )
                      : error,
                  );
                // Once dispatch begins, keep the answers even if one provider fails.
                return Effect.succeed<OrchestratorMcpCouncilResult["answers"][number]>({
                  providerInstanceId: member.providerInstanceId ?? null,
                  model: member.model,
                  taskId: accepted[index] ?? null,
                  status: accepted[index] === undefined ? "failed" : "unknown",
                  answer: null,
                  waitTimedOut: false,
                  error: error.message,
                });
              }),
            ),
          { concurrency: "unbounded" },
        );
        const known = answers.filter((answer) => answer.status !== "unknown");
        const unknown = answers.length - known.length;
        const pendingAnswers = known.filter(
          (answer) =>
            !["completed", "failed", "cancelled", "interrupted", "no_answer"].includes(
              answer.status,
            ),
        );
        // Neither one goes on by being waited for: one needs a reply, the other its plan's reset.
        const asking = pendingAnswers.filter((answer) => answer.pendingRequests !== undefined);
        const paused = pendingAnswers.filter((answer) => answer.status === "paused");
        const working = pendingAnswers.length - asking.length - paused.length;
        const answered = answers.filter((answer) => answer.answer !== null).length;
        const missing = known.length - answered - pendingAnswers.length;
        const pendingTaskIds = pendingAnswers.flatMap((answer) =>
          answer.taskId === null || asking.includes(answer) || paused.includes(answer)
            ? []
            : [answer.taskId],
        );
        const timedOutByAgentLimit =
          !steered &&
          councilDeadlineMs !== undefined &&
          answers.some((answer) => answer.waitTimedOut) &&
          (yield* Clock.currentTimeMillis) >= councilDeadlineMs;
        const members = (count: number, one: string, many: string) =>
          `${count} member${count === 1 ? ` ${one}` : `s ${many}`}`;
        const response = {
          answers,
          note: [
            ...(steered ? [STEER_NOTICE] : []),
            ...(timedOutByAgentLimit
              ? [councilAgentWaitLimitNotice(maxWaitMs, pendingTaskIds)]
              : []),
            ...(answered > 0
              ? [
                  "Compare the answers yourself: where they agree, where they differ and why. Then decide and tell the user which way you went and why; don't just count votes.",
                ]
              : []),
            ...(asking.length > 0
              ? [
                  `${members(asking.length, "asks", "ask")} something and ${asking.length === 1 ? "waits" : "wait"} for the reply: use t3_pending_request_read and _respond with its taskId as threadId and the request id.`,
                ]
              : []),
            ...(working > 0
              ? [`${members(working, "is", "are")} still answering and will wake you when done.`]
              : []),
            ...(paused.length > 0
              ? [
                  `${members(paused.length, "is", "are")} out of usage (see error) and will wake you after the reset; ask another model if you can't wait.`,
                ]
              : []),
            ...(missing > 0
              ? [`${members(missing, "gave", "gave")} no answer; tell the user which.`]
              : []),
            ...(unknown > 0
              ? [`${members(unknown, "has", "have")} unknown status; check task_status.`]
              : []),
          ].join(" "),
        };
        yield* Effect.forEach(
          response.answers,
          (answer, index) => {
            const ack = acknowledgements[index];
            if (
              !ack ||
              answer.taskId === null ||
              answer.status === "unknown" ||
              pendingAnswers.includes(answer)
            )
              return Effect.void;
            return ack.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Council result acknowledgement failed", {
                  taskId: answer.taskId,
                  cause,
                }),
              ),
            );
          },
          { concurrency: "unbounded", discard: true },
        );
        return response;
      }).pipe(Effect.withSpan("OrchestratorMcpService.council")),
  } satisfies OrchestratorMcpService["Service"];
  registerWorkflowsDelegate((scope, key) => {
    const workflowScope = {
      ...scope,
      requestNamespace: `${WORKFLOW_START}${scope.thread?.threadId}`,
    };
    const commandId = stableCommandId({
      scope: workflowScope,
      requestKey: key,
      operation: "delegate-task",
    });
    return {
      key: commandId,
      threadId: derive.delegatedTaskThread({ commandId }),
      spawn: (input) => service.delegateTask(workflowScope, { ...input, clientRequestId: key }),
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => registerWorkflowsDelegate(null)));
  if (outbox) {
    // Resolve a lost confirmation before grouping any overdue notes with later arrivals.
    // Notes that cannot be read now stay saved for the next start: the server starts without them.
    const pending = yield* outbox.heldUpdates.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not read the held subagent updates", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    const latestDue =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(HELD_PARENT_MESSAGE_MAX_WAIT);
    for (const group of Map.groupBy(pending, (row) => row.commandId).values()) {
      const first = group[0]!;
      yield* Effect.gen(function* () {
        if (yield* alreadyDispatched(first.threadId, first.commandId))
          return yield* outbox.settleHeldUpdates(
            group.map((row) => row.id),
            true,
          );
        for (const row of group) {
          if (row.request.type === "subagent-update.held")
            addWaiting(row.threadId, {
              ...row.request.message,
              // The clock can have gone back since.
              due: Math.min(Date.parse(row.availableAt), latestDue),
            });
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not check held subagent updates", {
            threadId: first.threadId,
            cause,
          }),
        ),
      );
    }
    // Recovery first ends the turns the restart cut: until then their lead looks busy. And a
    // start that is given up before it is ready must not have sent anything.
    if (heldByParent.size > 0)
      yield* forkParked(Effect.forEach([...heldByParent.keys()], startWatch, { discard: true }));
  }
  return OrchestratorMcpService.of(service);
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | Crypto.Crypto
  | LocalFiles.LocalFileAttachments
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | ManagedProjectFolders.ManagedProjectFolders
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | UsageLimitSources.UsageLimitSources
> = Layer.effect(OrchestratorMcpService, make);
