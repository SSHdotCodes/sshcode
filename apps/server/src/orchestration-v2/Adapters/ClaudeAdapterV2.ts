import { OVERVIEW_OFFER_ACTION_TOOL, type ProviderTurnId } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as SpawnLauncher from "../../process/SpawnLauncher.ts";
import { overviewOfferFromToolResult } from "../../overview/overviewActionResult.ts";
// @effect-diagnostics nodeBuiltinImport:off -- This server module uses the Node runtime on the provider host.
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import { claudeTaskOutputRoots, tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import {
  classifyClaudeNativeTool,
  type ClaudeToolClassification,
} from "@t3tools/shared/claudeNativeTools";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
  searchResultPreview,
} from "@t3tools/shared/toolActivity";
import { answerMcpElicitation } from "../../provider/mcpElicitation.ts";
import { withoutClaudeMemoryMarks } from "../../provider/replyMarks.ts";
import { field, text } from "../unknownField.ts";
import { readWorkflowAgentAnswers } from "../workflowAgentAnswers.ts";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  hasClaudeWorkflowSnapshot,
  mergeClaudeWorkflowProgress,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";

import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { prepareClaudeSharedSkillsDirectory } from "../../sharedSkills/claudePlugins.ts";
import {
  claudeReportedContextWindow,
  normalizeClaudeTurnTokenUsage,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import type {
  HookCallback,
  StopHookInput,
  CanUseTool,
  EffortLevel,
  ForkSessionOptions,
  ForkSessionResult,
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query as ClaudeQuery,
  Settings as ClaudeSdkSettings,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
  SDKAssistantMessage,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKTaskNotificationMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { loadClaudeSdk } from "../../provider/claudeSdk.ts";
import type {
  AskUserQuestionInput,
  WebSearchOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK takes a Node ChildProcess for the CLI.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- an incremental digest of a streamed file.
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { ClaudeHistoryOptions, forkClaudeSession } from "../../claudeHistoryWorker.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { envTrampoline, supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { generationSnapshot } from "@t3tools/shared/generationRate";
import {
  type ClaudeGeneration,
  makeClaudeGeneration,
  meterClaudeGenerationFrame,
} from "./ClaudeGeneration.ts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ClaudeSettings,
  defaultInstanceIdForDriver,
  mcpServerVariableRecord,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderGoal,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2WorkflowRunHandles,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemWait,
  type OrchestrationV2WebSearchResult,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRequestKind,
  ProviderSessionId,
  type ProviderUserInputAnswers,
  type ProviderThreadId,
  type MessageId,
  type RunId,
  type ResolvedMcpServer,
  type ThreadId,
  isOverviewThreadId,
} from "@t3tools/contracts";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import { ClaudeKeepWarmSkip } from "../ClaudeKeepWarm.ts";
import { nextCronRun } from "../../scheduling/nextCronRun.ts";
import type { ClaudeTimerProcess } from "../ClaudeTimers.ts";
import { isProviderStartedTurn } from "../NotificationMailbox.ts";
import { claudeKeepWarmRateLimitBlock, claudeKeepWarmUsageDelta } from "./ClaudeKeepWarmUsage.ts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  claudeProgramReader,
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "../../provider/Drivers/ClaudeExecutable.ts";
import { planClaudeSkillDispatch } from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import { withoutDeleteCharacters } from "../../utils/deleteCharacters.ts";
import {
  discoverClaudeSkills,
  skillOverrideSettingsPaths,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import * as ServerConfig from "../../config.ts";
import * as ClaudeConnectorMemory from "../ClaudeConnectorMemory.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import {
  claudeSignedOutMessage,
  makeClaudeEnvironment,
} from "../../provider/Drivers/ClaudeHome.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogContextWindowTokens,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  claudeRateLimitEventToUpdate,
  claudeUsageResponseToLimits,
  isClaudeModelLimitRejection,
  type ClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  mergeProviderInstanceEnvironment,
  withAnthropicClaudeOutputLimit,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  type ClaudePlanUsage,
  hasFreshClaudePlanUsage,
  splitClaudeToken,
  usesClaudeLogin,
} from "../../provider/Drivers/ClaudeLogin.ts";
import {
  SubagentsEnabled,
  currentAgentBehavior,
  isSlashCommand,
  orchestrationInstructionsFor,
  orchestrationSettingsInstructionsFor,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  mcpToolPresentation,
  normalizeMcpText,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import { mcpFailureNotice } from "@t3tools/provider-core/server/mcpFailureNotice";
import { withClaudeCommandsOnFirstUse } from "./claudeMcpCommands.ts";
import { makeSilentMcpServers } from "./silentMcpServers.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  isProviderConnectionFailure,
  isRejectedLaunch,
  makeProviderFailure,
  makeProviderRetryTurnItem,
  providerRetryProgress,
  PROVIDER_RETRY_BUDGET_MS,
  sleepWhileAwake,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { overviewClaudeQueryOptions, overviewPromptText } from "../../overview/overviewAgent.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudeCopyOf,
  claudeCursorBefore,
  claudeCursorInTranscript,
  claudeEntriesByUuid,
  claudePreparedCompactionTail,
  claudeReadTaskReports,
  claudeTranscriptLines,
  claudeTranscriptReader,
  type ClaudeTranscriptReadOptions,
  detachClaudeCompactionTask,
  isUnusedClaudeCompaction,
} from "./claudePreparedCompaction.ts";
import { shouldPrepareBackgroundCompaction } from "../BackgroundCompaction.ts";
import {
  claudeContextLimits,
  claimBackgroundCompaction,
  permitsClaudePreparation,
  type ClaudeContextLimits,
} from "./ClaudeContextLimits.ts";
import { OVERVIEW_STATUS_CONTEXT_KEY } from "../../overview/statusText.ts";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
export const CLAUDE_AGENT_SDK_QUERY_PROTOCOL = "claude-agent-sdk.query" as const;

function claudeContextWindow(modelSelection: ModelSelection): number | null {
  return (
    resolveClaudeCatalogContextWindowTokens(BUNDLED_CLAUDE_MODEL_CATALOG, modelSelection) ?? null
  );
}

interface ClaudeCacheCreation {
  readonly ephemeral_1h_input_tokens: number;
  readonly ephemeral_5m_input_tokens: number;
}

// Claude Code writes 1h cache entries on a subscription within its limits and
// 5m entries otherwise (API key, Bedrock, Vertex, extra usage). A response
// that wrote nothing leaves the TTL unknown.
function claudePromptCacheTtlMs(
  cacheCreation: ClaudeCacheCreation | null | undefined,
): number | undefined {
  if (!cacheCreation) return undefined;
  if (cacheCreation.ephemeral_1h_input_tokens > 0) return 60 * 60_000;
  if (cacheCreation.ephemeral_5m_input_tokens > 0) return 5 * 60_000;
  return undefined;
}

function optionalClaudeUsageTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function claudeMessageInputTokens(usage: {
  readonly input_tokens?: number | null | undefined;
  readonly cache_creation_input_tokens?: number | null | undefined;
  readonly cache_read_input_tokens?: number | null | undefined;
}): number {
  return (
    (optionalClaudeUsageTokenCount(usage.input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_creation_input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_read_input_tokens) ?? 0)
  );
}

export function claudeProviderTurnTokenUsage(
  usage: {
    readonly input_tokens?: number | null | undefined;
    readonly cache_creation_input_tokens?: number | null | undefined;
    readonly cache_read_input_tokens?: number | null | undefined;
    readonly iterations?: SDKAssistantMessage["message"]["usage"]["iterations"] | undefined;
    readonly cache_creation?: ClaudeCacheCreation | null | undefined;
    readonly output_tokens?: number | null | undefined;
  },
  maxTokens: number | null,
  updatedAt: string,
) {
  const sample = claudeContextSample(usage);
  const inputTokens = claudeMessageInputTokens(sample);
  const outputTokens = optionalClaudeUsageTokenCount(sample.output_tokens) ?? 0;
  const cachedInputTokens = optionalClaudeUsageTokenCount(sample.cache_read_input_tokens) ?? 0;
  const promptCacheTtlMs = claudePromptCacheTtlMs(usage.cache_creation);
  return {
    usedTokens: inputTokens + outputTokens,
    maxTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    ...(promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs }),
    updatedAt,
  };
}

type ClaudeMessageUsage = Parameters<typeof claudeProviderTurnTokenUsage>[0];

// Advisor calls can count the same prompt several times in the billed total.
function claudeContextSample(usage: ClaudeMessageUsage) {
  if (!Array.isArray(usage.iterations)) return usage;
  return usage.iterations.findLast((iteration) => iteration?.type === "message") ?? usage;
}

// message_delta usage is cumulative for its message. Fields it leaves null or
// absent keep their message_start value; explicit zeros replace it.
function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      optionalClaudeUsageTokenCount(delta.input_tokens) ??
      optionalClaudeUsageTokenCount(current.input_tokens) ??
      0,
    cache_creation_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_creation_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_read_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      optionalClaudeUsageTokenCount(delta.output_tokens) ??
      optionalClaudeUsageTokenCount(current.output_tokens) ??
      0,
  };
}
export const CLAUDE_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_PROVIDER);
// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
// Entry extensions the Claude SDK runs through node instead of executing.
const CLAUDE_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"];
// The SDK puts no deadline on control requests. The CLI answers
// mcp_set_servers once each server connected or hit its own 30 s timeout.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
// A /compact of a large session takes minutes; one still running after this is stuck.
const CLAUDE_BACKGROUND_COMPACTION_TIMEOUT = "20 minutes";
// Every background compaction leaves a whole copy of the session on disk, and the SDK's fork
// loads all of it in its worker. Larger sessions are left to Claude's own compaction.
const CLAUDE_COMPACTION_MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
// Long lead chats reach several GB, which would take too long to read through.
const CLAUDE_TRANSCRIPT_MAX_BYTES = 512 * 1024 * 1024;
// The SDK leaves query() boot unbounded, and it takes about a minute on a host
// with CPUs heavily oversubscribed, so boot gets its own, longer deadline.
const CLAUDE_BOOT_TIMEOUT = "5 minutes";
// Claude names a conversation it cannot find within a tenth of a second of starting. One that has
// not by now gets its prompt as before.
const CLAUDE_LOST_CONVERSATION_TIMEOUT = "10 seconds";
// How long a subagent that reported its result while its own background work runs may
// take to be resumed by that work. A dev server it left behind never resumes it.
const CLAUDE_SUBAGENT_RESUME_GRACE = "10 minutes";
// The CLI connects the account's claude.ai connectors (Gmail, Claude Docs and
// the like) about a second after it boots and does not hold the first turn for
// them. A resumed conversation whose first message lands before that is told
// the connector has gone and, a turn later, that it is back, with its whole
// instruction block again, in every chat and subagent of that process. Holding
// the first message until the connectors answer keeps both notes out.
const CLAUDE_CONNECTOR_WAIT_MS = 2_500;
const CLAUDE_CONNECTOR_POLL_MS = 100;

interface ClaudeMcpServerState {
  readonly name: string;
  readonly status: string;
  readonly scope?: string | undefined;
}

/** `undefined` while no claude.ai connector is listed; otherwise whether all of them have answered. */
export function claudeAiConnectorsAnswered(
  servers: ReadonlyArray<ClaudeMcpServerState>,
): boolean | undefined {
  const connectors = servers.filter(
    (server) => server.scope === "claudeai" || server.name.startsWith("claude.ai "),
  );
  return connectors.length === 0
    ? undefined
    : connectors.every((server) => server.status !== "pending");
}

/** Whether this launch can have claude.ai connectors that an earlier turn announced. */
export function claudeLaunchMayHaveConnectors(options: {
  readonly resume?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}): boolean {
  const env = options.env ?? {};
  const enabled = env.ENABLE_CLAUDEAI_MCP_SERVERS?.trim().toLowerCase();
  return (
    // A new conversation has nothing announced yet, so nothing can be "gone".
    options.resume !== undefined &&
    enabled !== "false" &&
    enabled !== "0" &&
    // Another endpoint is not a claude.ai login.
    !env.ANTHROPIC_BASE_URL
  );
}

/**
 * Polls the CLI until every claude.ai connector has answered, the deadline
 * passes, or the CLI cannot say (an older CLI, a closed process): never longer
 * than the deadline, and never a failure.
 */
export const awaitClaudeAiConnectors = Effect.fnUntraced(function* (
  status: () => Promise<ReadonlyArray<ClaudeMcpServerState>>,
  deadlineMs: number = CLAUDE_CONNECTOR_WAIT_MS,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  let listed = false;
  while (true) {
    const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
    if (waitedMs >= deadlineMs) return { listed, answered: false, waitedMs };
    const servers = yield* Effect.tryPromise(status).pipe(
      Effect.timeoutOption(Duration.millis(deadlineMs - waitedMs)),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (servers === undefined) {
      return { listed, answered: false, waitedMs: (yield* Clock.currentTimeMillis) - startedAt };
    }
    const answered = claudeAiConnectorsAnswered(servers);
    listed ||= answered !== undefined;
    if (answered === true) {
      return { listed, answered: true, waitedMs: (yield* Clock.currentTimeMillis) - startedAt };
    }
    yield* Effect.sleep(Duration.millis(CLAUDE_CONNECTOR_POLL_MS));
  }
});

/**
 * Starts the Claude CLI as the leader of its own process group. When the CLI
 * exits it stops the MCP servers it started, but not their children: a
 * plugin's `bun run start` wrapper dies and its `bun server.ts` keeps running,
 * writing to a pipe nobody reads (#3089). Those stay in the CLI's group, so
 * the rest of the group gets SIGKILL once the CLI exits for any reason.
 * Commands the agent runs through its Bash tool start their own groups, so
 * background jobs it launched are reaped by `onExit` stopping the owned agent scope.
 *
 * The SDK reads stderr only from its own spawn, where it redacts credentials
 * before adding the tail to exit errors. Here the caller reads it, so exit
 * errors carry only the code or signal.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: (signal: NodeJS.Signals | null) => void,
  throughEnv = false,
): NodeChildProcess.ChildProcessWithoutNullStreams {
  // A native cwd makes libuv wait for chdir and the PATH search, which a hung mount stalls
  // with the whole server; through `env` both run in the child.
  const launch = (throughEnv
    ? envTrampoline(options.command, options.args, options.cwd)
    : undefined) ?? { command: options.command, args: options.args, cwd: options.cwd };
  const child = SpawnLauncher.spawn(launch.command, launch.args, {
    ...("cwd" in launch ? { cwd: launch.cwd } : {}),
    env: options.env,
    signal: options.signal,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  child.once("exit", (_code, signal) => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {
      // The group is already empty.
    }
    // The SDK escalates a requested close to SIGKILL. That signal cannot
    // identify the victim of a concurrent OOM in another chat.
    onExit?.(child.killed || options.signal.aborted ? null : signal);
  });
  return child;
}

/**
 * Reads away what the CLI writes to stderr. Asked after it ended, tells whether it ended before
 * any answer because it did not know an option it was started with. The text itself stays here:
 * it can hold private things.
 */
function watchRejectedLaunch(child: NodeChildProcess.ChildProcess): () => Promise<boolean> {
  // Node hands out a child without any pipes when the server has no file handles left.
  const { stdout, stderr } = child;
  if (!stdout || !stderr) return async () => false;
  let start = "";
  const closed = new Promise<void>((resolve) => stderr.once("close", resolve));
  stderr
    .setEncoding("utf8")
    .on("data", (chunk: string) => {
      if (start.length < 4_096) start = (start + chunk).slice(0, 4_096);
    })
    .on("error", () => {});
  return async () => {
    if ((stdout as NodeNet.Socket).bytesRead > 0) return false;
    await closed;
    return isRejectedLaunch(child.exitCode, start);
  };
}

export const ClaudeProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const CLAUDE_CODE_PRESET_TOOLS = {
  type: "preset",
  preset: "claude_code",
} satisfies NonNullable<ClaudeQueryOptions["tools"]>;

export type ClaudeAgentSdkQueryToolList = ReadonlyArray<string>;
export interface ClaudeAgentSdkQueryPresetTools {
  readonly type: "preset";
  readonly preset: "claude_code";
}
export type ClaudeAgentSdkQueryTools = ClaudeAgentSdkQueryToolList | ClaudeAgentSdkQueryPresetTools;

export const CLAUDE_READ_ONLY_ALLOWED_TOOLS = ["Read", "Glob", "Grep"] as const;

function claudeAgentSdkQueryToolsForSdk(
  tools: ClaudeAgentSdkQueryTools,
): NonNullable<ClaudeQueryOptions["tools"]> {
  if (isClaudeAgentSdkQueryToolList(tools)) {
    return [...tools];
  }
  return { type: tools.type, preset: tools.preset };
}

function isClaudeAgentSdkQueryToolList(
  tools: ClaudeAgentSdkQueryTools,
): tools is ClaudeAgentSdkQueryToolList {
  return Array.isArray(tools);
}

type ClaudeAgentSdkThreadIdentity =
  | {
      readonly sessionId: string;
      readonly resume?: never;
    }
  | {
      readonly sessionId?: never;
      readonly resume: string;
    };

export type ClaudeAgentSdkQueryOptions = Omit<
  ClaudeQueryOptions,
  "maxTurns" | "model" | "permissionMode" | "resume" | "sessionId" | "tools"
> & {
  readonly model: string;
  readonly tools: NonNullable<ClaudeQueryOptions["tools"]>;
  readonly permissionMode: NonNullable<ClaudeQueryOptions["permissionMode"]>;
} & ClaudeAgentSdkThreadIdentity;

export interface ClaudeAgentSdkQueryOpenInput {
  /** The CLI's restored timers are available before the first Stop hook. */
  readonly onInitialize?: (response: unknown) => void;
  /** A helper process beside the thread's agent: Force stop and OOM reports keep the agent's. */
  readonly untracked?: true;
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkQuerySession {
  /** A fresh, prompt-free check on the same CLI. A transport failure cannot confirm a sign-out. */
  readonly checkLogin?: Effect.Effect<ClaudePlanUsage | "unreachable" | undefined>;
  readonly contextLimits?: Effect.Effect<ClaudeContextLimits | undefined>;
  readonly claimBackgroundCompaction?: Effect.Effect<boolean>;
  readonly messages: Stream.Stream<SDKMessage, ClaudeAgentSdkQueryRunnerError>;
  readonly offer: (
    message: SDKUserMessage,
    onQueued?: () => void,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setModel: (model: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly applyFlagSettings: (
    settings: ClaudeFlagSettings,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setPermissionMode: (
    mode: PermissionMode,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly scopeUnit?: string | undefined;
  /** MCP servers the session started without because they did not answer lately. */
  readonly lateMcpServers?: ReadonlyArray<string>;
  /** Why MCP servers failed, by name, in the CLI's words. They can echo a key: never show them. */
  readonly mcpServerErrors?: Effect.Effect<Readonly<Record<string, string>>>;
  /** Moves the foreground task one tool call started to the background; false when none matched. */
  readonly backgroundTasks: (
    toolUseId: string,
  ) => Effect.Effect<boolean, ClaudeAgentSdkQueryRunnerError>;
  readonly interrupt: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Claude Code's `/btw`: answered from this process's conversation, with no tools. */
  readonly askSideQuestion?: (
    question: string,
    history: ReadonlyArray<ProviderAdapter.ProviderAdapterV2SideQuestionExchange>,
  ) => Effect.Effect<ClaudeSideQuestionResult, ClaudeAgentSdkQueryRunnerError>;
  readonly warmCache?: (input: {
    readonly latestSendAtMs: number;
    readonly onSend: Effect.Effect<void>;
  }) => Effect.Effect<
    ProviderAdapter.ProviderSessionKeepWarmUsage,
    ClaudeAgentSdkQueryRunnerError | ClaudeKeepWarmSkip
  >;
  readonly close: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Completes once the CLI process has exited, after its last transcript write. */
  readonly exited?: Effect.Effect<void>;
}

interface ClaudeSideQuestionRetry {
  readonly attempt: number;
  readonly maxAttempts: number;
}

type ClaudeSideQuestionResult = { readonly response: string; readonly synthetic: boolean } | null;

interface ClaudeQueryWithSideQuestions {
  readonly askSideQuestion?: (
    question: string,
    options?: {
      readonly history?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2SideQuestionExchange>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<ClaudeSideQuestionResult>;
}

/** The SDK ships `askSideQuestion` (the `/btw` control request) without declaring it. */
function askClaudeSideQuestion(
  queryRuntime: ClaudeQuery,
  question: string,
  history: ReadonlyArray<ProviderAdapter.ProviderAdapterV2SideQuestionExchange>,
  signal: AbortSignal,
): Promise<ClaudeSideQuestionResult> {
  const ask = (queryRuntime as ClaudeQuery & ClaudeQueryWithSideQuestions).askSideQuestion;
  if (typeof ask !== "function") {
    return Promise.reject(new Error("This Claude Agent SDK cannot ask side questions."));
  }
  return ask.call(queryRuntime, question, {
    ...(history.length === 0 ? {} : { history }),
    signal,
  });
}

type ClaudeQueryStreamExit = Exit.Exit<void, ClaudeAgentSdkQueryRunnerError>;

export class ClaudeAgentSdkQueryRunnerError extends Schema.TaggedError<ClaudeAgentSdkQueryRunnerError>()(
  "ClaudeAgentSdkQueryRunnerError",
  {
    method: Schema.String,
    cause: Schema.Defect(),
    /** The CLI did not know an option it was started with. */
    rejectedLaunch: Schema.optionalKey(Schema.Literal(true)),
    /** Why the CLI could not start, in its own words for the person. */
    startupFailure: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return "Claude Agent SDK query failed.";
  }
}

export class ClaudeBackgroundWorkBlocksQueryReplacementError extends Schema.TaggedError<ClaudeBackgroundWorkBlocksQueryReplacementError>()(
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  {},
) {
  override get message(): string {
    return "Claude is still running background agents or commands, and this model or setting change would end them. Wait for them to finish, or press Stop, then send the message again.";
  }
}

export interface ClaudeAgentSdkQueryRunnerShape {
  readonly allocateSessionId: Effect.Effect<string, ClaudeAgentSdkQueryRunnerError>;
  readonly open: (
    input: ClaudeAgentSdkQueryOpenInput,
  ) => Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError>;
  readonly forkSession: (
    input: ClaudeAgentSdkSessionForkInput,
  ) => Effect.Effect<ForkSessionResult, ClaudeAgentSdkQueryRunnerError>;
  /** The tool call that launched a subagent, read from the CLI's session storage. */
  readonly subagentLaunchToolUseId: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  readonly assertComplete: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** For a session that is over: ends every CLI process it still has and waits until they exit. */
  readonly awaitProcessExit?: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("t3/orchestration-v2/Adapters/ClaudeAdapterV2/ClaudeAgentSdkQueryRunner") {}

export interface ClaudeAgentSdkSessionForkInput {
  readonly configDir?: string | undefined;
  readonly sessionId: string;
  readonly options: ForkSessionOptions;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkSubagentLookupInput {
  readonly configDir?: string | undefined;
  readonly sessionId: string;
  readonly agentId: string;
  readonly dir: string | null;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  { phase: Schema.Literals(["initialize", "setMcpServers"]) },
) {
  override get message(): string {
    return this.phase === "initialize"
      ? "Claude timed out while starting up. Try again; if it keeps failing, check Claude and the server logs."
      : "Claude timed out while registering its MCP tools. Try again; if it keeps failing, check Claude and the server logs.";
  }
}

const QUERY_ENDED_BEFORE_TURN = "Claude provider query ended before the turn could start.";
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isClaudeAgentSdkQueryRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);
const isClaudeMcpRegistrationTimeoutError = Schema.is(ClaudeMcpRegistrationTimeoutError);
const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);
const isProviderAdapterV2Error = Schema.is(ProviderAdapter.ProviderAdapterV2Error);

function queryRunnerError(cause: unknown, method: string): ClaudeAgentSdkQueryRunnerError {
  return isClaudeAgentSdkQueryRunnerError(cause)
    ? cause
    : new ClaudeAgentSdkQueryRunnerError({ cause, method });
}

function closeClaudeQuery(queryRuntime: ClaudeQuery) {
  return Effect.try({
    try: () => queryRuntime.close(),
    catch: (cause) => queryRunnerError(cause, "close"),
  });
}

// Iterate the Query itself, not query[Symbol.asyncIterator]() (the raw
// sdkMessages generator). The raw generator's return() queues behind the
// in-flight read of the next CLI message and never settles while the CLI is
// idle, deadlocking stream interruption (and with it, session scope close).
// Query.return() runs cleanup() first, which closes the transport and
// unblocks that read.
export function claudeQueryMessages(queryRuntime: ClaudeQuery): AsyncIterable<SDKMessage, void> {
  return { [Symbol.asyncIterator]: () => queryRuntime };
}

/** The end of the stream when the CLI wrote a message that was cut off. */
export class ClaudeCutMessageError extends Schema.TaggedError<ClaudeCutMessageError>()(
  "ClaudeCutMessageError",
  {},
) {}

/** A streamed piece of text. When one is lost, the whole message still follows. */
const STREAMED_PIECE = '{"type":"stream_event"';

/**
 * Calls back when the CLI wrote a message that was cut off. The SDK drops such a line without a
 * word, and a turn whose last message was lost would never end. Every streamed word passes here,
 * so only the two ends of a line are looked at. Reading may start in the middle of a line.
 */
export function watchCutClaudeMessages(stdout: NodeStream.Readable, onCut: () => void) {
  let head: string | undefined;
  let last = 0;
  stdout.on("data", (chunk: Buffer) => {
    for (let from = 0; from < chunk.length;) {
      const newline = chunk.indexOf(0x0a, from);
      const to = newline === -1 ? chunk.length : newline;
      if (head !== undefined && to > from) {
        const missing = STREAMED_PIECE.length - head.length;
        if (missing > 0) head += chunk.toString("latin1", from, Math.min(to, from + missing));
        last = chunk[to - 1]!;
      }
      if (newline === -1) return;
      if (head?.startsWith('{"') && head !== STREAMED_PIECE && last !== 0x7d && last !== 0x0d)
        onCut();
      head = "";
      from = newline + 1;
    }
  });
}

/**
 * The CLI's messages as they come. A plain loop reads them, so messages that arrive together wake
 * the adapter once instead of once each. Nothing piles up that the SDK would not already hold: it
 * reads the CLI into an unbounded list of its own. With the CLI's `stdout`, a message that was cut
 * off ends the stream with a `ClaudeCutMessageError`, after the messages before it.
 */
export const claudeQueryMessageStream = <E>(
  messages: AsyncIterable<SDKMessage, void>,
  onError: (cause: unknown) => E,
  stdout?: () => NodeStream.Readable | undefined,
): Stream.Stream<SDKMessage, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<SDKMessage, E | Cause.Done>();
      const iterator = messages[Symbol.asyncIterator]();
      yield* Effect.addFinalizer(() =>
        Queue.shutdown(queue).pipe(Effect.andThen(Effect.promise(async () => iterator.return?.()))),
      );
      const fail = (cause: unknown) => Queue.failCauseUnsafe(queue, Cause.fail(onError(cause)));
      let cut = false;
      const output = stdout?.();
      // Only beside the SDK, which reads by now: a first listener would take its lines away.
      if (output != null && output.listenerCount("data") > 0)
        watchCutClaudeMessages(output, () => {
          cut = true;
          // The SDK hands on the lines before this one without waiting for anything else.
          setImmediate(fail, new ClaudeCutMessageError());
        });
      const read = async () => {
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done === true) return void Queue.endUnsafe(queue);
            // The SDK passes on any line of JSON, also one that is no message, such as `[]`.
            if (typeof next.value.type !== "string") continue;
            // The end of the turn may come in the same piece as the cut message before it.
            if (cut && next.value.type === "result") return void fail(new ClaudeCutMessageError());
            if (!Queue.offerUnsafe(queue, next.value)) return;
          }
        } catch (cause) {
          fail(cause);
        }
      };
      void read();
      return Stream.fromQueue(queue);
    }),
  );

export interface ClaudeAgentSdkLoggedQueryOptions {
  readonly model: ClaudeAgentSdkQueryOptions["model"];
  readonly tools: ClaudeAgentSdkQueryOptions["tools"];
  readonly permissionMode: ClaudeAgentSdkQueryOptions["permissionMode"];
  readonly sessionId?: string;
  readonly resume?: string;
  readonly resumeSessionAt?: ClaudeAgentSdkQueryOptions["resumeSessionAt"];
  readonly cwd?: ClaudeAgentSdkQueryOptions["cwd"];
  readonly allowedTools?: ClaudeAgentSdkQueryOptions["allowedTools"];
  readonly disallowedTools?: ClaudeAgentSdkQueryOptions["disallowedTools"];
  readonly settings?: ClaudeAgentSdkQueryOptions["settings"];
  readonly effort?: ClaudeAgentSdkQueryOptions["effort"];
  readonly includePartialMessages?: true;
  readonly pathToClaudeCodeExecutable?: ClaudeAgentSdkQueryOptions["pathToClaudeCodeExecutable"];
  readonly hasExtraArgs?: true;
  readonly allowDangerouslySkipPermissions?: true;
  readonly hasCanUseTool?: true;
  readonly hasEnvironment?: true;
  readonly hasMcpServers?: true;
}

export type ClaudeAgentSdkProtocolLogEvent =
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.open";
        readonly options: ClaudeAgentSdkLoggedQueryOptions;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "prompt.offer";
        readonly message: SDKUserMessage;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_model";
        readonly model: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.apply_flag_settings";
        readonly settings: ClaudeFlagSettings;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_permission_mode";
        readonly mode: PermissionMode;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.stop_task";
        readonly taskId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.background_tasks";
        readonly toolUseId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.side_question";
        readonly question: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.interrupt";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.close";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.fork";
        readonly sessionId: string;
        readonly options: ForkSessionOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.forked";
        readonly sessionId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.lookup";
        readonly sessionId: string;
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.found";
        readonly toolUseId: string | null;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: SDKMessage;
    };

export type ClaudeAgentSdkProtocolLogger = (
  event: ClaudeAgentSdkProtocolLogEvent,
) => Effect.Effect<void>;

export function loggedClaudeQueryOptions(
  options: ClaudeAgentSdkQueryOptions,
): ClaudeAgentSdkLoggedQueryOptions {
  return {
    model: options.model,
    tools: options.tools,
    permissionMode: options.permissionMode,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.resumeSessionAt === undefined ? {} : { resumeSessionAt: options.resumeSessionAt }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
    ...(options.disallowedTools === undefined ? {} : { disallowedTools: options.disallowedTools }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.includePartialMessages === true ? { includePartialMessages: true } : {}),
    ...(options.pathToClaudeCodeExecutable === undefined
      ? {}
      : { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }),
    ...(options.extraArgs === undefined ? {} : { hasExtraArgs: true }),
    ...(options.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(options.canUseTool === undefined ? {} : { hasCanUseTool: true }),
    ...(options.env === undefined ? {} : { hasEnvironment: true }),
    ...(options.mcpServers === undefined ? {} : { hasMcpServers: true }),
  };
}

export function makeClaudeAgentSdkProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): ClaudeAgentSdkProtocolLogger | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    return nativeEventLogger
      .write(
        {
          provider: CLAUDE_PROVIDER,
          protocol: CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: boundProviderEventForLogging(event),
        },
        input.threadId,
      )
      .pipe(Effect.ignore);
  };
}

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. T3 installs
// canUseTool in every mode on purpose (AskUserQuestion, ask rules), so it is per-session noise.
export function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return;
    }
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

const execClaudeHistory = NodeUtil.promisify(NodeChildProcess.execFile);
const encodeHistoryOptions = Schema.encodeSync(Schema.fromJsonString(ClaudeHistoryOptions));

const readClaudeAccountHistory = Effect.fnUntraced(function* (
  configDir: string,
  method: "forkSession" | "holdsMessage" | "subagentLaunchToolUseId",
  sessionId: string,
  options: typeof ClaudeHistoryOptions.Type,
) {
  const executable = yield* HostProcess.ExecutablePath;
  const args = yield* HostProcess.Arguments;
  const entry = (yield* HostProcess.IsExecutable)
    ? "__claude-history"
    : import.meta.url.endsWith(".ts")
      ? NodeURL.fileURLToPath(new URL("../../claude-history-worker.ts", import.meta.url))
      : NodePath.join(NodePath.dirname(args[1]!), "claude-history-worker.mjs");
  const environment = yield* HostProcess.Environment;
  return yield* Effect.tryPromise({
    try: async (signal) =>
      (
        await execClaudeHistory(
          executable,
          [entry, method, sessionId, encodeHistoryOptions(options)],
          {
            env: { ...environment, CLAUDE_CONFIG_DIR: configDir },
            signal,
            timeout: 30_000,
          },
        )
      ).stdout,
    catch: (cause) => queryRunnerError(cause, method),
  });
});

// Where a CLI started with this environment keeps its sessions; undefined is the server's own.
function claudeHistoryConfigDir(
  environment: Readonly<Record<string, string | undefined>>,
  cwd: string | null | undefined,
) {
  const configDir = environment.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) return NodePath.resolve(cwd ?? ".", configDir);
  const home = environment.HOME ?? environment.USERPROFILE;
  return home ? NodePath.resolve(home, ".claude") : undefined;
}

export const layerQueryRunner: Layer.Layer<
  ClaudeAgentSdkQueryRunner,
  never,
  Crypto.Crypto | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    const agentScope = yield* AgentScope;
    const platform = yield* HostProcess.Platform;
    const spawnThroughEnv = platform !== "win32" && (yield* Effect.promise(supportsEnvChdir));
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const liveProcesses = new Map<ProviderSessionId, Map<ClaudeSpawnedProcess, Promise<void>>>();
    const silentMcpServers = makeSilentMcpServers();
    const connectorMemory =
      (yield* ClaudeConnectorMemory.ClaudeConnectorMemoryRef) ??
      ClaudeConnectorMemory.makeInMemory();

    const allocateSessionId = crypto
      .randomUUIDv4()
      .pipe(Effect.mapError((cause) => queryRunnerError(cause, "allocateSessionId")));
    const forkSession = Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (
      input: ClaudeAgentSdkSessionForkInput,
    ) {
      const protocolLogger = makeClaudeAgentSdkProtocolLogger({
        nativeEventLogger,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      });
      const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
        protocolLogger === undefined ? Effect.void : protocolLogger(event);
      yield* logProtocolEvent({
        direction: "outgoing",
        stage: "decoded",
        payload: {
          type: "session.fork",
          sessionId: input.sessionId,
          options: input.options,
        },
      });
      const result = yield* input.configDir === undefined
        ? Effect.tryPromise({
            try: () => forkClaudeSession(input.sessionId, input.options),
            catch: (cause) => queryRunnerError(cause, "forkSession"),
          })
        : readClaudeAccountHistory(
            input.configDir,
            "forkSession",
            input.sessionId,
            input.options,
          ).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String })),
              ),
            ),
            Effect.mapError((cause) => queryRunnerError(cause, "forkSession")),
          );
      yield* logProtocolEvent({
        direction: "incoming",
        stage: "decoded",
        payload: {
          type: "session.forked",
          sessionId: result.sessionId,
        },
      });
      return result;
    });

    // The CLI loads only what follows a session's newest compaction, so it refuses to resume at
    // a rewind's head from before it. A copy that ends on that head resumes without one, and the
    // adapter takes on the copy's id when the CLI reports it.
    const forkAtUnreachableHead = Effect.fnUntraced(function* (
      input: ClaudeAgentSdkQueryOpenInput,
    ) {
      const { resumeSessionAt, ...options } = input.options;
      const sessionId = options.resume;
      if (sessionId === undefined || resumeSessionAt === undefined) return input;
      const dir = options.cwd === undefined ? {} : { dir: options.cwd };
      const configDir = claudeHistoryConfigDir(options.env ?? {}, options.cwd);
      return yield* Effect.gen(function* () {
        const held = yield* configDir === undefined
          ? Effect.tryPromise({
              try: async () => {
                const { getSessionMessages } = await loadClaudeSdk();
                return (await getSessionMessages(sessionId, dir)).some(
                  (message) => message.uuid === resumeSessionAt,
                );
              },
              catch: (cause) => queryRunnerError(cause, "getSessionMessages"),
            })
          : readClaudeAccountHistory(configDir, "holdsMessage", sessionId, {
              ...dir,
              messageId: resumeSessionAt,
            }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Boolean))),
              Effect.mapError((cause) => queryRunnerError(cause, "getSessionMessages")),
            );
        if (held) return input;
        const forked = yield* forkSession({
          sessionId,
          options: { ...dir, upToMessageId: resumeSessionAt },
          ...(configDir === undefined ? {} : { configDir }),
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        });
        return { ...input, options: { ...options, resume: forked.sessionId } };
      }).pipe(
        // Opening as asked still works for a chat that was never compacted.
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.claude-rewind-head-check-failed", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(input)),
        ),
      );
    });

    const withStartupRetry = (open: ClaudeAgentSdkQueryRunnerShape["open"]) =>
      Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
        requested: ClaudeAgentSdkQueryOpenInput,
      ) {
        // Before the first try, so a retry does not copy the session again.
        const input = yield* forkAtUnreachableHead(requested);
        const first = yield* Effect.exit(open(input));
        if (Exit.isSuccess(first)) return first.value;
        // A cleanup failure can accompany the timeout. Only reopen once the
        // old process is known to be gone and the timeout is the only failure.
        const reason = first.cause.reasons[0];
        if (
          first.cause.reasons.length !== 1 ||
          reason?._tag !== "Fail" ||
          !isClaudeMcpRegistrationTimeoutError(reason.error.cause)
        )
          return yield* first;
        const { resume, ...options } = input.options;
        if (resume !== undefined) return yield* open(input);
        // The first CLI can leave a transcript before accepting a prompt.
        // The adapter adopts the replacement id from Claude's init frame.
        const sessionId = yield* allocateSessionId;
        return yield* open({ ...input, options: { ...options, sessionId } });
      });

    return ClaudeAgentSdkQueryRunner.of({
      awaitProcessExit: (id) =>
        Effect.tryPromise({
          try: async () => {
            const live = [...(liveProcesses.get(id) ?? [])];
            // A CLI in the middle of a turn does not end when its input closes, and the SDK waits
            // two seconds before it sends this signal. On Windows `kill` leaves a CLI no time to save.
            if (platform !== "win32") for (const [child] of live) child.kill("SIGTERM");
            await Promise.all(live.map(([, exit]) => exit));
          },
          catch: (cause) => queryRunnerError(cause, "close"),
        }).pipe(
          Effect.timeout("10 seconds"),
          Effect.mapError((cause) => queryRunnerError(cause, "close")),
        ),
      allocateSessionId,
      open: withStartupRetry(
        Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
          const { query } = yield* Effect.tryPromise({
            try: loadClaudeSdk,
            catch: (cause) => queryRunnerError(cause, "query"),
          });
          const protocolLogger = makeClaudeAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          });
          const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
            protocolLogger === undefined ? Effect.void : protocolLogger(event);
          const promptQueue = yield* Queue.unbounded<SDKUserMessage>();
          const prompt = Stream.fromQueue(promptQueue).pipe(
            Stream.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
            ),
            Stream.toAsyncIterable,
          );
          // The SDK would pass `mcpServers` as an inline `--mcp-config` argument,
          // which every local user can read. They go over the CLI's stdin control
          // channel instead, so header credentials stay out of its argv and out
          // of the environment every command the agent runs inherits.
          const { mcpServers, ...givenOptions } = input.options;
          const queryOptions = {
            ...givenOptions,
            ...(givenOptions.env && {
              env: { ...givenOptions.env, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" },
            }),
          };
          // The SDK spawns a native binary as `path ...executableArgs ...sdkArgs`,
          // which lets the agent scope wrapper go in front of the CLI. The SDK
          // runs a script entry through node instead, so those launch unwrapped.
          const binaryPath = queryOptions.pathToClaudeCodeExecutable;
          const launch =
            binaryPath === undefined ||
            CLAUDE_SCRIPT_EXTENSIONS.some((ext) => binaryPath.endsWith(ext))
              ? undefined
              : yield* agentScope.wrap({
                  command: binaryPath,
                  args: [],
                  name: "claude",
                  threadId: input.untracked ? undefined : input.threadId,
                  env: queryOptions.env,
                });
          const options =
            launch === undefined || launch.args.length === 0
              ? queryOptions
              : {
                  ...queryOptions,
                  pathToClaudeCodeExecutable: launch.command,
                  executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
                };
          const unit = launch?.unit;
          const stopScope =
            unit === undefined
              ? undefined
              : (signal: NodeJS.Signals | null) =>
                  void runFork(agentScope.stop(unit, signal === "SIGKILL"));
          let rejectedLaunch: (() => Promise<boolean>) | undefined;
          let startupFailure: string | undefined;
          const spawnProcess =
            options.spawnClaudeCodeProcess ??
            ((spawnOptions: ClaudeSpawnOptions) => {
              if (platform !== "win32") {
                const child = spawnClaudeProcessGroup(spawnOptions, stopScope, spawnThroughEnv);
                rejectedLaunch = watchRejectedLaunch(child);
                return child;
              }
              const child = NodeChildProcess.spawn(spawnOptions.command, spawnOptions.args, {
                cwd: spawnOptions.cwd,
                env: spawnOptions.env,
                signal: spawnOptions.signal,
                windowsHide: true,
                stdio: ["pipe", "pipe", "pipe"],
              });
              child.stderr
                .setEncoding("utf8")
                .on("data", (chunk: string) => options.stderr?.(chunk));
              rejectedLaunch = watchRejectedLaunch(child);
              return child;
            });
          let spawnedProcess: ClaudeSpawnedProcess | undefined;
          let processExited = false;
          let processExit: Promise<void> | undefined;
          const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
            const child = spawnProcess(spawnOptions);
            spawnedProcess = child;
            processExited = child.exitCode !== null || child.signalCode != null;
            processExit = new Promise<void>((resolve) => {
              const onExit = () => {
                processExited = true;
                child.off("exit", onExit);
                child.off("error", onError);
                resolve();
              };
              const onError = () => {
                if ("pid" in child && child.pid === undefined) onExit();
              };
              if (processExited) {
                resolve();
              } else {
                child.once("exit", onExit);
                // A failed spawn has no PID and never emits exit. Errors on
                // an already running child still need to wait for its real exit.
                child.once("error", onError);
              }
            });
            const pending =
              liveProcesses.get(input.providerSessionId) ??
              new Map<ClaudeSpawnedProcess, Promise<void>>();
            liveProcesses.set(input.providerSessionId, pending);
            pending.set(child, processExit);
            void processExit.then(() => {
              pending.delete(child);
              if (pending.size === 0) liveProcesses.delete(input.providerSessionId);
            });
            return child;
          };
          let lateMcpServers: ReadonlyArray<string> = [];
          let joiningMcpServers: Fiber.Fiber<void> | undefined;
          const stopJoining = Effect.suspend(() =>
            joiningMcpServers === undefined ? Effect.void : Fiber.interrupt(joiningMcpServers),
          );
          const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
            Effect.try({
              try: () =>
                withoutClaudeCanUseToolShadowedWarning(() =>
                  query({
                    prompt,
                    options: { ...options, spawnClaudeCodeProcess },
                  }),
                ),
              catch: (cause) => queryRunnerError(cause, "query"),
            }).pipe(
              Effect.tap((queryRuntime) =>
                restore(
                  Effect.gen(function* () {
                    if (mcpServers !== undefined) {
                      const timedOut = (phase: ClaudeMcpRegistrationTimeoutError["phase"]) => () =>
                        Effect.logWarning("orchestration-v2.claude-mcp-registration-timeout", {
                          threadId: input.threadId,
                          providerSessionId: input.providerSessionId,
                          phase,
                        }).pipe(
                          Effect.andThen(
                            Effect.fail(
                              queryRunnerError(
                                new ClaudeMcpRegistrationTimeoutError({ phase }),
                                phase,
                              ),
                            ),
                          ),
                        );
                      // Wait for boot first, so a slow start does not spend the registration deadline.
                      yield* Effect.promise(() =>
                        queryRuntime.initializationResult().catch(() => undefined),
                      ).pipe(
                        Effect.timeoutOrElse({
                          duration: CLAUDE_BOOT_TIMEOUT,
                          orElse: timedOut("initialize"),
                        }),
                      );
                      // A rejected request or a server that failed to connect
                      // leaves the turn without those tools, as `--mcp-config`
                      // did. Error texts and the CLI's mcp_status response can
                      // echo the headers, so only server names are logged.
                      const { now, later } = silentMcpServers.split(mcpServers);
                      lateMcpServers = later;
                      const [took, failed] = yield* Effect.tryPromise(() =>
                        queryRuntime.setMcpServers(now),
                      ).pipe(
                        Effect.map((result) => Object.keys(result.errors)),
                        Effect.orElseSucceed(() => Object.keys(now)),
                        Effect.timeoutOrElse({
                          duration: CLAUDE_MCP_REGISTRATION_TIMEOUT,
                          orElse: timedOut("setMcpServers"),
                        }),
                        Effect.timed,
                      );
                      yield* silentMcpServers.learn(queryRuntime, now, took);
                      if (later.length > 0)
                        joiningMcpServers = runFork(
                          silentMcpServers.join(queryRuntime, mcpServers, later),
                        );
                      if (failed.length > 0) {
                        yield* Effect.logWarning(
                          "orchestration-v2.claude-mcp-servers-unavailable",
                          {
                            threadId: input.threadId,
                            servers: failed,
                          },
                        );
                      }
                    }
                    if (claudeLaunchMayHaveConnectors(queryOptions)) {
                      const login = queryOptions.env?.CLAUDE_CONFIG_DIR ?? "";
                      if (connectorMemory.hasNone(login)) {
                        // The message goes out now. One look after the time a connector needs
                        // makes the next launch wait again if the account got one since.
                        runFork(
                          Effect.sleep(Duration.millis(CLAUDE_CONNECTOR_WAIT_MS)).pipe(
                            Effect.andThen(
                              Effect.tryPromise(() => queryRuntime.mcpServerStatus()).pipe(
                                Effect.timeout(Duration.millis(CLAUDE_CONNECTOR_WAIT_MS)),
                              ),
                            ),
                            Effect.flatMap((servers) =>
                              claudeAiConnectorsAnswered(servers) === undefined
                                ? Effect.void
                                : connectorMemory.remember(login, false),
                            ),
                            Effect.ignore,
                          ),
                        );
                      } else {
                        // A busy CLI that left the last look unanswered says nothing about the login.
                        let unanswered = false;
                        const waited = yield* awaitClaudeAiConnectors(async () => {
                          unanswered = true;
                          const servers = await queryRuntime.mcpServerStatus();
                          unanswered = false;
                          return servers;
                        });
                        if (
                          !waited.listed &&
                          !unanswered &&
                          waited.waitedMs >= CLAUDE_CONNECTOR_WAIT_MS
                        )
                          yield* connectorMemory.remember(login, true);
                        yield* Effect.logInfo("orchestration-v2.claude-connector-wait", {
                          threadId: input.threadId,
                          ...waited,
                        });
                      }
                    }
                    yield* logProtocolEvent({
                      direction: "outgoing",
                      stage: "decoded",
                      payload: {
                        type: "query.open",
                        options: loggedClaudeQueryOptions(input.options),
                      },
                    });
                  }),
                ).pipe(
                  Effect.onError(() =>
                    Queue.shutdown(promptQueue).pipe(
                      Effect.andThen(stopJoining),
                      Effect.andThen(
                        Effect.tryPromise({
                          try: async () => {
                            if (spawnedProcess !== undefined && !processExited)
                              spawnedProcess.kill("SIGKILL");
                            await processExit;
                          },
                          catch: (cause) => queryRunnerError(cause, "close"),
                        }).pipe(Effect.timeout("10 seconds")),
                      ),
                      Effect.ensuring(
                        Effect.tryPromise({
                          try: () => queryRuntime[Symbol.asyncDispose](),
                          catch: (cause) => queryRunnerError(cause, "close"),
                        }).pipe(Effect.orDie),
                      ),
                      Effect.orDie,
                    ),
                  ),
                ),
              ),
            ),
          );

          if (input.onInitialize) {
            // The SDK caches this promise. No second control request or delay to the first prompt.
            void queryRuntime
              .initializationResult()
              .then(input.onInitialize, () => input.onInitialize?.(undefined));
          }
          const readPlanUsage = () =>
            queryRuntime.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
              skipBehaviors: true,
            });
          return {
            ...(!options.env?.ANTHROPIC_BASE_URL && usesClaudeLogin(options.env ?? {})
              ? {
                  checkLogin: Effect.tryPromise(readPlanUsage).pipe(
                    Effect.timeout("5 seconds"),
                    Effect.map((usage) => (hasFreshClaudePlanUsage(usage) ? usage : undefined)),
                    Effect.catch((error) => {
                      const cause = error.cause;
                      const unreachable =
                        error._tag === "TimeoutError" ||
                        (cause instanceof Error &&
                          isProviderConnectionFailure(
                            cause.message,
                            "code" in cause && typeof cause.code === "string" ? cause.code : null,
                          ));
                      return Effect.succeed(unreachable ? ("unreachable" as const) : undefined);
                    }),
                  ),
                }
              : {}),
            contextLimits: claudeContextLimits(queryRuntime),
            claimBackgroundCompaction: yield* claimBackgroundCompaction(queryRuntime),
            messages: claudeQueryMessageStream(
              claudeQueryMessages(queryRuntime),
              (cause) => queryRunnerError(cause, "fromAsyncIterable"),
              () => spawnedProcess?.stdout,
            ).pipe(
              Stream.filter((message) => {
                startupFailure ??= claudeStartupFailure(message);
                return startupFailure === undefined;
              }),
              Stream.concat(
                Stream.suspend(() =>
                  startupFailure === undefined
                    ? Stream.empty
                    : Stream.fail(queryRunnerError("Claude Code did not start.", "query")),
                ),
              ),
              Stream.mapError((error) =>
                startupFailure === undefined
                  ? error
                  : new ClaudeAgentSdkQueryRunnerError({
                      method: error.method,
                      cause: error.cause,
                      startupFailure,
                    }),
              ),
              Stream.catch((error) =>
                Stream.fromEffect(
                  Effect.promise(async () => rejectedLaunch?.() ?? false).pipe(
                    Effect.timeoutOrElse({
                      duration: "1 second",
                      orElse: () => Effect.succeed(false),
                    }),
                    Effect.flatMap((rejected) =>
                      Effect.fail(
                        rejected
                          ? new ClaudeAgentSdkQueryRunnerError({
                              method: error.method,
                              cause: error.cause,
                              rejectedLaunch: true,
                            })
                          : error,
                      ),
                    ),
                  ),
                ),
              ),
              Stream.mapArrayEffect((messages) =>
                Effect.as(
                  Effect.forEach(
                    messages,
                    (message) =>
                      logProtocolEvent({
                        direction: "incoming",
                        stage: "decoded",
                        payload: message,
                      }),
                    { discard: true },
                  ),
                  messages,
                ),
              ),
              Stream.ensuring(Queue.shutdown(promptQueue)),
            ),
            offer: (message, onQueued) =>
              Effect.uninterruptibleMask((restore) =>
                restore(
                  Effect.suspend(() =>
                    processExited ? Effect.succeed(false) : Queue.offer(promptQueue, message),
                  ),
                ).pipe(
                  Effect.flatMap((accepted) =>
                    accepted
                      ? Effect.sync(() => onQueued?.())
                      : Effect.fail(queryRunnerError("Prompt queue closed", "offer/closed")),
                  ),
                ),
              ).pipe(
                Effect.asVoid,
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "prompt.offer",
                      message,
                    },
                  }),
                ),
              ),
            setModel: (model) =>
              Effect.tryPromise({
                try: () => queryRuntime.setModel(model),
                catch: (cause) => queryRunnerError(cause, "setModel"),
              }).pipe(
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "query.set_model",
                      model,
                    },
                  }),
                ),
              ),
            applyFlagSettings: (settings) =>
              Effect.tryPromise({
                try: () => queryRuntime.applyFlagSettings(settings),
                catch: (cause) => queryRunnerError(cause, "applyFlagSettings"),
              }).pipe(
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "query.apply_flag_settings",
                      settings,
                    },
                  }),
                ),
              ),
            setPermissionMode: (mode) =>
              Effect.tryPromise({
                try: () => queryRuntime.setPermissionMode(mode),
                catch: (cause) => queryRunnerError(cause, "setPermissionMode"),
              }).pipe(
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "query.set_permission_mode",
                      mode,
                    },
                  }),
                ),
              ),
            lateMcpServers,
            scopeUnit: unit,
            mcpServerErrors: Effect.tryPromise(() => queryRuntime.mcpServerStatus()).pipe(
              Effect.timeout("2 seconds"),
              Effect.map((servers) =>
                Object.fromEntries(
                  servers.flatMap(({ name, error }) =>
                    error === undefined ? [] : [[name, error]],
                  ),
                ),
              ),
              Effect.orElseSucceed(() => ({})),
            ),
            stopTask: (taskId) =>
              Effect.tryPromise({
                try: () => queryRuntime.stopTask(taskId),
                catch: (cause) => queryRunnerError(cause, "stopTask"),
              }).pipe(
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: { type: "query.stop_task", taskId },
                  }),
                ),
              ),
            backgroundTasks: (toolUseId) =>
              Effect.tryPromise({
                try: () => queryRuntime.backgroundTasks(toolUseId),
                catch: (cause) => queryRunnerError(cause, "backgroundTasks"),
              }).pipe(
                Effect.tap(() =>
                  logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: { type: "query.background_tasks", toolUseId },
                  }),
                ),
              ),
            interrupt: Effect.tryPromise({
              try: () => queryRuntime.interrupt(),
              catch: (cause) => queryRunnerError(cause, "interrupt"),
            }).pipe(
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.interrupt",
                  },
                }),
              ),
            ),
            askSideQuestion: (question, history) =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "query.side_question", question },
              }).pipe(
                Effect.andThen(
                  Effect.tryPromise({
                    try: (signal) => askClaudeSideQuestion(queryRuntime, question, history, signal),
                    catch: (cause) => queryRunnerError(cause, "askSideQuestion"),
                  }),
                ),
              ),
            warmCache: (input) =>
              Effect.gen(function* () {
                const readUsage = Effect.tryPromise({
                  try: readPlanUsage,
                  catch: (cause) => queryRunnerError(cause, "keepWarmUsage"),
                });
                const before = yield* readUsage;
                const weekly = before.rate_limits?.seven_day?.utilization;
                if (weekly != null && weekly >= 95)
                  return yield* new ClaudeKeepWarmSkip({ reason: "weekly_limit" });
                // The usage endpoint can take time. Recheck the wall clock at the actual send.
                if ((yield* Clock.currentTimeMillis) > input.latestSendAtMs)
                  return yield* new ClaudeKeepWarmSkip({ reason: "expired" });
                yield* input.onSend;
                const answer = yield* Effect.tryPromise({
                  try: (signal) => askClaudeSideQuestion(queryRuntime, "Say ok.", [], signal),
                  catch: (cause) => queryRunnerError(cause, "keepWarm"),
                });
                if (answer === null || answer.synthetic)
                  return yield* queryRunnerError("no_model_response", "keepWarm");
                const requestFinishedAtMs = yield* Clock.currentTimeMillis;
                const after = yield* readUsage;
                const usage = claudeKeepWarmUsageDelta(
                  before.session.model_usage,
                  after.session.model_usage,
                );
                if (usage === null)
                  return yield* new ClaudeKeepWarmSkip({ reason: "usage_unavailable" });
                return { ...usage, requestFinishedAtMs };
              }),
            close: Queue.shutdown(promptQueue).pipe(
              Effect.andThen(stopJoining),
              Effect.andThen(closeClaudeQuery(queryRuntime)),
              // A handoff must not resume this native transcript until its
              // writer has exited. SDK close only signals the transport.
              Effect.andThen(
                Effect.tryPromise({
                  try: async () => {
                    await processExit;
                  },
                  catch: (cause) => queryRunnerError(cause, "close"),
                }).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.mapError((cause) => queryRunnerError(cause, "close")),
                ),
              ),
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.close",
                  },
                }),
              ),
            ),
            exited: Effect.promise(() => processExit ?? Promise.resolve()),
          } satisfies ClaudeAgentSdkQuerySession;
        }),
      ),
      forkSession,
      subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
        function* (input: ClaudeAgentSdkSubagentLookupInput) {
          const protocolLogger = makeClaudeAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          });
          const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
            protocolLogger === undefined ? Effect.void : protocolLogger(event);
          yield* logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "subagent.lookup",
              sessionId: input.sessionId,
              agentId: input.agentId,
            },
          });
          // The CLI stamps every message of a subagent's transcript with the
          // tool call that launched it; one message is enough.
          const options = input.dir === null ? {} : { dir: input.dir };
          const toolUseId = yield* input.configDir === undefined
            ? Effect.tryPromise({
                try: async () => {
                  const { getSubagentMessages } = await loadClaudeSdk();
                  const messages = await getSubagentMessages(input.sessionId, input.agentId, {
                    ...options,
                    limit: 1,
                  });
                  return messages[0]?.parent_tool_use_id ?? null;
                },
                catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
              })
            : readClaudeAccountHistory(
                input.configDir,
                "subagentLaunchToolUseId",
                input.sessionId,
                { ...options, agentId: input.agentId },
              ).pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(Schema.String))),
                ),
                Effect.mapError((cause) => queryRunnerError(cause, "getSubagentMessages")),
              );
          yield* logProtocolEvent({
            direction: "incoming",
            stage: "decoded",
            payload: { type: "subagent.found", toolUseId },
          });
          return toolUseId;
        },
      ),
      assertComplete: Effect.void,
    });
  }),
);

type ClaudeFlagSettings = Parameters<ClaudeQuery["applyFlagSettings"]>[0];

/**
 * Thinking is a launch flag (`--thinking`), so only a new process can change
 * it. Clearing an explicit effort also needs one: the live reset goes to the
 * model default, while a new process reads the user's settings files.
 */
function canApplyClaudeSelectionLive(
  live: CompiledClaudeModelSelection,
  next: CompiledClaudeModelSelection,
): boolean {
  return (
    live.settings.alwaysThinkingEnabled === next.settings.alwaysThinkingEnabled &&
    (next.effort !== undefined || live.effort === undefined)
  );
}

/**
 * Flag settings that move a live process to `selection`. `null` clears a key
 * a new process for `selection` would not set.
 */
function claudeLiveSelectionFlagSettings(
  selection: CompiledClaudeModelSelection,
): ClaudeFlagSettings {
  return {
    ...(selection.effort === undefined ? {} : { effortLevel: selection.effort as EffortLevel }),
    fastMode: selection.settings.fastMode ?? null,
    ultracode: selection.settings.ultracode ?? null,
  };
}

export function makeClaudeQueryOptions(input: {
  readonly modelSelection: ModelSelection;
  readonly nativeThreadId: string;
  readonly title?: string;
  readonly resume: boolean;
  /**
   * Claude refuses to resume a chat that another account began, unless it is told that this is
   * wanted. Here it always is: the chat was moved to this account, by the person or at a limit.
   */
  readonly takesOverChats?: boolean;
  readonly resumeSessionAt?: string;
  readonly cwd: string | null;
  /**
   * The attachments dir grant lets the agent Read/copy pasted images at the
   * paths appended to the turn text, without an approval prompt. It is a leaf
   * directory holding only attachment files; siblings like secrets/ and
   * state.sqlite stay ungranted.
   */
  readonly attachmentsDir?: string;
  readonly settings?: ClaudeSettings;
  readonly sdkSettings?: string | ClaudeSdkSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  /**
   * `<stateDir>/shared-skills-claude`, whose `.claude/skills/<name>` entries
   * are the enabled library skills. Claude publishes those directory names.
   */
  readonly sharedSkillsDir?: string;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly permissionMode?: PermissionMode;
  readonly canUseTool?: CanUseTool;
  readonly onUserDialog?: ClaudeQueryOptions["onUserDialog"];
  readonly supportedDialogKinds?: ClaudeQueryOptions["supportedDialogKinds"];
  readonly onElicitation?: ClaudeQueryOptions["onElicitation"];
  /** Selects the shortened orchestration rules when this chat has subagents off. */
  readonly threadId?: string;
  readonly subagentsEnabled?: (threadId: string | undefined) => boolean;
  readonly isSubagent?: boolean;
}): ClaudeAgentSdkQueryOptions {
  const compiledSelection = compileClaudeModelSelection(input.modelSelection);
  const {
    "permission-mode": _launchArgPermissionMode,
    "dangerously-skip-permissions": _launchArgSkipPermissions,
    ...launchArgs
  } = input.settings === undefined
    ? {}
    : parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  const extraArgs =
    input.resume && input.takesOverChats
      ? { ...launchArgs, "allow-account-switch": null }
      : launchArgs;
  // Thinking runs as Claude Code configures it. Summaries are only requested
  // when the instance's launch args ask for them (`--thinking-display summarized`).
  const requestThinkingSummaries =
    compiledSelection.settings.alwaysThinkingEnabled !== false &&
    extraArgs["thinking-display"] === "summarized";
  const threadIdentity: ClaudeAgentSdkThreadIdentity = input.resume
    ? { resume: input.nativeThreadId }
    : { sessionId: input.nativeThreadId };
  const selectedTools = input.tools ?? CLAUDE_CODE_PRESET_TOOLS;
  const selectionSettings =
    Object.keys(compiledSelection.settings).length === 0
      ? undefined
      : (compiledSelection.settings as ClaudeSdkSettings);
  const querySettings =
    selectionSettings === undefined
      ? input.sdkSettings
      : typeof input.sdkSettings === "object" && input.sdkSettings !== null
        ? ({ ...input.sdkSettings, ...selectionSettings } as ClaudeSdkSettings)
        : selectionSettings;
  const effectiveQuerySettings =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(input.settings.autoCompactWindow),
        } as ClaudeSdkSettings);
  const disallowedTools = claudeDisallowedTools(input.disallowedTools);
  const options: ClaudeAgentSdkQueryOptions = {
    model: compiledSelection.apiModelId,
    // T3 names threads; a supplied title skips Claude's redundant naming request.
    ...(input.title === undefined ? {} : { title: input.title }),
    tools: claudeAgentSdkQueryToolsForSdk(selectedTools),
    permissionMode: input.permissionMode ?? "default",
    includePartialMessages: true,
    // Without it a subagent the turn waits for shows only its tool calls, and one that another
    // subagent started shows nothing until it ends.
    forwardSubagentText: true,
    ...(compiledSelection.effort === undefined
      ? {}
      : {
          effort: compiledSelection.effort as NonNullable<ClaudeQueryOptions["effort"]>,
        }),
    ...threadIdentity,
    ...(input.resumeSessionAt === undefined ? {} : { resumeSessionAt: input.resumeSessionAt }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: [...input.allowedTools] }),
    ...(disallowedTools === undefined ? {} : { disallowedTools: [...disallowedTools] }),
    ...(input.canUseTool === undefined ? {} : { canUseTool: input.canUseTool }),
    ...(input.permissionMode === "bypassPermissions"
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(requestThinkingSummaries
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          settings:
            typeof effectiveQuerySettings === "string"
              ? effectiveQuerySettings
              : {
                  ...effectiveQuerySettings,
                  showThinkingSummaries: true,
                },
        }
      : effectiveQuerySettings === undefined
        ? {}
        : { settings: effectiveQuerySettings }),
    ...(input.onUserDialog === undefined ? {} : { onUserDialog: input.onUserDialog }),
    ...(input.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: input.supportedDialogKinds }),
    ...(input.onElicitation === undefined ? {} : { onElicitation: input.onElicitation }),
    ...(input.settings?.binaryPath
      ? { pathToClaudeCodeExecutable: input.settings.binaryPath }
      : {}),
    ...(input.environment === undefined
      ? {}
      : {
          env: withoutBackgroundCommandLimit(withAnthropicClaudeOutputLimit(input.environment)),
        }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    systemPrompt: {
      type: "preset" as const,
      preset: "claude_code" as const,
      append:
        buildRuntimeInstructions({ harness: "Claude Code" }) +
        (input.mcpServers?.["t3-code"] === undefined
          ? ""
          : orchestrationInstructionsFor(input.threadId, input.subagentsEnabled, input.isSubagent)),
    },
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  const additionalDirectories = [
    ...(input.cwd === null ? [] : [input.cwd]),
    ...(input.attachmentsDir === undefined ? [] : [input.attachmentsDir]),
    ...(input.sharedSkillsDir === undefined ? [] : [input.sharedSkillsDir]),
  ];
  const withDirectories =
    additionalDirectories.length === 0 ? options : { ...options, additionalDirectories };
  return input.cwd === null ? withDirectories : { ...withDirectories, cwd: input.cwd };
}

/**
 * Claude Code takes every Agent SDK host for an unattended run and stops its background commands
 * after 30 minutes, or 2 hours at most. In its terminal and desktop app they run until they end.
 * The value is the longest a timer can wait (about 25 days); a longer one would fire at once.
 */
function withoutBackgroundCommandLimit(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const longestTimeoutMs = String(2 ** 31 - 1);
  return {
    BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: longestTimeoutMs,
    BASH_MAX_TIMEOUT_MS: longestTimeoutMs,
    ...environment,
  };
}

const isSessionCrons = Schema.is(
  Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      schedule: Schema.String,
      recurring: Schema.Boolean,
      prompt: Schema.String,
    }),
  ),
);

/**
 * The timers of a Stop hook, which cuts a prompt after 1,000 characters. `prompts` are the whole
 * ones. One whose next time Claude leaves out is read from its cron fields.
 */
function claudeTimers(
  crons: Readonly<NonNullable<StopHookInput["session_crons"]>>,
  prompts: ReadonlySet<string>,
  nowMs: number,
): ReadonlyArray<ProviderAdapter.ProviderSessionTimer> {
  return crons.flatMap((cron) => {
    const due = field(cron, "next_fire_at");
    const at = typeof due === "number" ? due : nextCronRun(cron.schedule, nowMs);
    const cut = /^([^]*)… \[\+\d+ chars\]$/.exec(cron.prompt)?.[1];
    const whole = cut === undefined ? undefined : [...prompts].find((text) => text.startsWith(cut));
    return at === null
      ? []
      : [
          {
            id: cron.id,
            at,
            prompt: whole ?? cron.prompt,
            ...(cron.recurring ? { repeats: cron.schedule } : {}),
            ...(field(cron, "loop") === true ? { wakeup: true as const } : {}),
          },
        ];
  });
}

// Settings > Agents Subagents = None turns off Claude Code's native Agent tool too.
function claudeDisallowedTools(
  disallowedTools: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  return currentAgentBehavior().subagents === "none"
    ? [...new Set([...(disallowedTools ?? []), "Agent"])]
    : disallowedTools;
}

/**
 * What a live process fixed at launch that the user's settings change: the disallowed tools and
 * the settings-derived part of `systemPrompt.append`. A process whose key differs is replaced,
 * which re-reads the whole prompt cache, so the key leaves out text that changes on its own
 * (bot memory, the drive line). Overview chats send their own fixed prompt and no tools.
 */
export function claudeInstructionSettingsKey(input: {
  readonly threadId: string;
  readonly subagentsEnabled: (threadId: string | undefined) => boolean;
  readonly isSubagent: boolean;
  readonly hasT3Mcp: boolean;
}): string {
  if (isOverviewThreadId(input.threadId)) return "";
  return JSON.stringify({
    disallowedTools: claudeDisallowedTools(undefined),
    append: input.hasT3Mcp
      ? orchestrationSettingsInstructionsFor(
          input.threadId,
          input.subagentsEnabled,
          input.isSubagent,
        )
      : "",
  });
}

export const CLAUDE_T3_MCP_TOOL_WILDCARD = "mcp__t3-code__*";

// Must stay in sync with the Tool.Readonly annotations on OrchestratorToolkit;
// ClaudeAdapterV2.test.ts cross-checks this list against the toolkit.
export const CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__t3-code__orchestrator_capabilities",
  "mcp__t3-code__usage_limits",
  "mcp__t3-code__list_scheduled_tasks",
  "mcp__t3-code__scheduled_task_runs",
  "mcp__t3-code__webhook_preview",
  "mcp__t3-code__list_api_keys",
  "mcp__t3-code__monitor_list",
  "mcp__t3-code__t3_thread_list",
  "mcp__t3-code__t3_thread_wait",
  "mcp__t3-code__t3_pending_request_list",
  "mcp__t3-code__t3_pending_request_read",
  "mcp__t3-code__t3_worktree_status",
  "mcp__t3-code__t3_worktree_list",
  "mcp__t3-code__t3_project_list",
  "mcp__t3-code__t3_project_read",
  "mcp__t3-code__t3_thread_search",
  "mcp__t3-code__t3_preview_list",
  "mcp__t3-code__t3_environment_read",
  "mcp__t3-code__html_preview",
  "mcp__t3-code__html_render",
];

// Claude Code aborts an HTTP MCP call after 60 s ("The operation timed out.")
// unless the server config sets `timeout`. T3's wait tools (t3_thread_wait,
// delegate_task mode=wait) legitimately block for up to an hour
// (MAX_WAIT_TIMEOUT_MS in OrchestratorMcpService), so the budget sits just
// above that and the server's own wait timeout is what ends a long call.
export const CLAUDE_T3_MCP_TOOL_TIMEOUT_MS = 65 * 60 * 1_000;

// The SDK's `allowedTools` only pre-approves tool calls; availability is the
// separate `tools` option. Attaching the t3-code MCP server therefore always
// pre-approves its tools (headless modes like `dontAsk` deny anything that is
// not pre-approved), but read-only sandboxes pre-approve only the annotated
// read-only orchestrator tools so a read-only session cannot silently spawn
// threads or scheduled tasks.
//
// The header carries the credential itself: the query runner sends
// `mcpServers` over the CLI's stdin, never its argv or environment.

export function claudeMcpQueryOverrides(input: {
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly readOnlySandbox: boolean;
  readonly allowedTools?: ReadonlyArray<string>;
}): {
  readonly allowedTools?: ReadonlyArray<string>;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly sdkSettings?: ClaudeSdkSettings;
} {
  const session = input.mcpSession;
  if (session === undefined) {
    return input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools };
  }
  const tools = session.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpAllowedTools = input.readOnlySandbox
    ? CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS
    : [CLAUDE_T3_MCP_TOOL_WILDCARD];
  // The user's servers are not pre-approved: full access already skips the
  // prompt, so an allow rule would only bypass the modes that ask to approve.
  return {
    allowedTools: Array.from(new Set([...(input.allowedTools ?? []), ...mcpAllowedTools])),
    mcpServers: {
      ...claudeUserMcpServers(tools.servers),
      "t3-code": {
        type: "http",
        url: session.endpoint,
        headers: {
          Authorization: session.authorizationHeader,
        },
        timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
      },
    },
    ...(tools.disabledSkills.length === 0
      ? {}
      : {
          // The flag-settings layer outranks the user's and project's
          // settings files, so an "off" here hides the skill from both the
          // model and the slash menu whatever those files say.
          sdkSettings: {
            skillOverrides: Object.fromEntries(
              tools.disabledSkills.map((name) => [name, "off" as const]),
            ),
          },
        }),
  };
}

const decodeClaudeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

// A running Claude keeps its history in memory. If its file disappears, it writes only the
// next messages back, still pointing at the deleted parent. Claude resumes that fragment silently.
// Normally the first message settles this. Only a dangling start needs a look for a later root.
function claudeConversationLine(sessionId: string, hasTurns: boolean) {
  let hasStart = !hasTurns;
  let hasMessage = false;
  return (line: string) => {
    const decoded = decodeClaudeTranscriptLine(line);
    if (Option.isNone(decoded)) {
      if (line.trim()) hasStart = true; // Unknown format: defer to Claude.
      return hasStart && hasMessage;
    }
    const entry = decoded.value;
    const message = entry.type === "user" || entry.type === "assistant";
    hasMessage ||= message;
    hasStart ||=
      entry.parentUuid === null ||
      entry.isCompactSummary === true ||
      entry.subtype === "compact_boundary" ||
      entry.forkedFrom != null ||
      ((message || typeof entry.uuid === "string") &&
        (typeof entry.parentUuid !== "string" ||
          typeof entry.uuid !== "string" ||
          entry.sessionId !== sessionId ||
          entry.isSidechain === true));
    return hasMessage && hasStart;
  };
}

const CLAUDE_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const CLAUDE_COPY_HOME = "t3-copy-";
const decodeClaudeAbsorbedSteer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("queue-operation"),
      operation: Schema.Literal("remove"),
      reason: Schema.Literal("absorbed_mid_turn"),
      commandUuid: Schema.String,
    }),
  ),
);

function claudeUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
): NonNullable<ClaudeQueryOptions["mcpServers"]> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.transport.type === "stdio"
        ? {
            type: "stdio" as const,
            command: server.transport.command,
            args: [...server.transport.args],
            env: mcpServerVariableRecord(server.transport.env),
          }
        : claudeHttpMcpServer(server.transport),
    ]),
  );
}

type ClaudeHttpMcpServer = Extract<
  NonNullable<ClaudeQueryOptions["mcpServers"]>[string],
  { type: "http" }
>;

/**
 * The CLI reads a pre-registered OAuth client from `oauth` (`claude mcp add --client-id` writes
 * the same shape), though the SDK's config type does not list it yet.
 */
function claudeHttpMcpServer(transport: Extract<ResolvedMcpServer["transport"], { type: "http" }>) {
  const { oauth } = transport;
  return {
    type: "http" as const,
    url: transport.url,
    headers: mcpServerVariableRecord(transport.headers),
    ...(oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: oauth.clientId,
            ...(oauth.clientSecret?.value ? { clientSecret: oauth.clientSecret.value } : {}),
          },
        }),
  } as ClaudeHttpMcpServer;
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: ClaudeProviderCapabilitiesV2,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function textFromClaudeContent(
  content: (SDKAssistantMessage | SDKUserMessage)["message"]["content"],
): string {
  if (typeof content === "string") return content;
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

// Claude 5.1 and later return the text written ahead of a tool call as a
// thinking block, at most one per call, instead of a text block. Summarized
// display makes it look like reasoning, so only the second of two thinking
// blocks right before a tool call is treated as that text. The first may be
// empty: the default display omits the reasoning's text.
function claudeWritesUpdatesAsThinking(model: string): boolean {
  const match = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 5 || (major === 5 && Number(match[2] ?? 0) >= 1);
}

// In SDK mode Claude reports `/goal` only through the transcript (its
// `active_goal` event is remote-only): synthetic command output names the
// goal, and each unmet evaluator check returns as Stop hook feedback.
const CLAUDE_GOAL_SET_PREFIX = "Goal set: ";
const CLAUDE_GOAL_ACTIVE = /^Goal active: ([\s\S]+?) \((?:not yet evaluated|(\d+) turns?)\)/u;

const claudeGoalCheckPrefix = (goal: OrchestrationV2ProviderGoal) =>
  `Stop hook feedback:\n[${goal.objective}]: `;

/**
 * The goal after one root SDK frame, or undefined when the frame says nothing
 * about it. Completion has no frame of its own; see finalizeActiveTurn.
 */
function nextClaudeGoal(
  current: OrchestrationV2ProviderGoal | null,
  message: SDKMessage,
): OrchestrationV2ProviderGoal | null | undefined {
  if (message.type === "assistant") {
    if (message.parent_tool_use_id !== null || message.message.model !== "<synthetic>") {
      return undefined;
    }
    const text = textFromClaudeContent(message.message.content).trim();
    if (text.startsWith(CLAUDE_GOAL_SET_PREFIX)) {
      const objective = text.slice(CLAUDE_GOAL_SET_PREFIX.length).trim();
      return objective.length === 0 ? undefined : { objective, status: "active", checks: 0 };
    }
    if (text.startsWith("Goal cleared: ") || text.startsWith("No goal set")) return null;
    const active = CLAUDE_GOAL_ACTIVE.exec(text);
    if (active?.[1] === undefined) return undefined;
    return {
      ...(current?.objective === active[1] ? current : {}),
      objective: active[1],
      status: "active",
      checks: Number(active[2] ?? 0),
    };
  }
  if (
    message.type !== "user" ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic !== true ||
    current === null
  ) {
    return undefined;
  }
  const prefix = claudeGoalCheckPrefix(current);
  const text = textFromClaudeContent(message.message.content);
  if (!text.startsWith(prefix)) return undefined;
  return {
    ...current,
    status: "active",
    checks: (current.checks ?? 0) + 1,
    lastCheck: text.slice(prefix.length).trim(),
  };
}

/**
 * Messages Claude takes back: it dropped the reply, for example because its tool call could not be
 * read, and asks the model again. The first retry frame names them, and so does the next reply.
 */
function claudeWithdrawnMessages(message: SDKMessage): ReadonlyArray<unknown> {
  // Newer than the SDK's own types.
  const uuids =
    message.type === "user"
      ? Reflect.get(message, "retracted_message_uuids")
      : message.type === "assistant"
        ? Reflect.get(message, "supersedes")
        : undefined;
  return Array.isArray(uuids) ? uuids : [];
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

/** Compares a subagent result with its routed text regardless of block joins. */
function normalizeClaudeResultText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function assistantTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  // The root result reports CLI-generated API failures through the terminal error item.
  if (
    message.type !== "assistant" ||
    (message.parent_tool_use_id === null &&
      message.message.model === "<synthetic>" &&
      message.error !== undefined)
  ) {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: textFromClaudeContent(message.message.content),
  };
}

function resultTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "result" || message.subtype !== "success") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: message.result,
  };
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly forkedFrom?: NonNullable<OrchestrationV2ProviderThread["forkedFrom"]>;
  readonly nativeMetadata?: OrchestrationV2ProviderThread["nativeMetadata"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    ...(input.nativeMetadata === undefined ? {} : { nativeMetadata: input.nativeMetadata }),
    createdAt: input.now,
    updatedAt: input.now,
  };
}

const getNativeThreadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing a native Claude session id.`,
    });
  }
  return nativeThreadId;
});

const isSyntheticClaudeTurnId = (nativeTurnId: string): boolean => nativeTurnId.startsWith("turn:");

const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.status === "completed" ||
  turn.status === "interrupted" ||
  turn.status === "failed" ||
  turn.status === "cancelled";

const getNativeConversationHeadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeHeadRef = providerThread.nativeConversationHeadRef;
  if (nativeHeadRef === null) {
    return undefined;
  }
  if (nativeHeadRef.driver !== CLAUDE_PROVIDER) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a non-Claude native conversation head reference.`,
    });
  }
  if (nativeHeadRef.nativeId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a Claude native conversation head reference without a native id.`,
    });
  }
  return nativeHeadRef.nativeId;
});

/** Claude's newest message from before the first of these turns, or undefined. */
type ClaudeMessageBeforeTurns = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
) => Effect.Effect<string | undefined>;

const resolveClaudeForkUpToMessageId = Effect.fn("ClaudeAdapterV2.resolveForkUpToMessageId")(
  function* (
    input: ProviderAdapter.ProviderAdapterV2ForkThreadInput,
    messageBeforeTurns: ClaudeMessageBeforeTurns,
  ) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return undefined;
    }

    const sourceTurns = input.sourceProviderTurns
      .filter((turn) => turn.providerThreadId === input.sourceProviderThread.id)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const boundaryIndex = sourceTurns.findIndex((turn) => turn.id === input.providerTurnId);
    if (boundaryIndex < 0) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Claude thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    const boundaryNativeId = sourceTurns[boundaryIndex]?.nativeTurnRef?.nativeId;
    if (
      boundaryNativeId !== undefined &&
      boundaryNativeId !== null &&
      !isSyntheticClaudeTurnId(boundaryNativeId)
    ) {
      return boundaryNativeId;
    }

    const terminalTurnsAfterBoundary = sourceTurns
      .slice(boundaryIndex + 1)
      .filter(isTerminalProviderTurn);
    if (terminalTurnsAfterBoundary.length === 0) {
      return undefined;
    }

    // A turn stopped before any answer has no message of its own to name.
    const lastMessage = yield* messageBeforeTurns(terminalTurnsAfterBoundary);
    if (lastMessage !== undefined) return lastMessage;

    return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
      driver: CLAUDE_PROVIDER,
      providerThreadId: input.sourceProviderThread.id,
      cause: `Cannot fork Claude thread from prior provider turn ${input.providerTurnId}: no SDK assistant message cursor was recorded for that turn.`,
    });
  },
);

const resolveClaudeRollbackResumeSessionAt = Effect.fn(
  "ClaudeAdapterV2.resolveRollbackResumeSessionAt",
)(function* (
  input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
  messageBeforeTurns: ClaudeMessageBeforeTurns,
) {
  switch (input.target.type) {
    case "thread_start":
      return null;
    case "provider_turn": {
      const target = input.target;
      if (target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CLAUDE_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: target turn belongs to provider thread ${target.providerTurn.providerThreadId}.`,
        });
      }

      const nativeTurnRef = target.providerTurn.nativeTurnRef;
      if (
        nativeTurnRef !== null &&
        nativeTurnRef.driver === CLAUDE_PROVIDER &&
        nativeTurnRef.nativeId !== null &&
        !isSyntheticClaudeTurnId(nativeTurnRef.nativeId)
      ) {
        return nativeTurnRef.nativeId;
      }

      const providerTurnsAfterTarget = input.providerThreadTurns.filter(
        (turn) => turn.ordinal > target.providerTurn.ordinal && isTerminalProviderTurn(turn),
      );
      if (providerTurnsAfterTarget.length === 0) {
        return null;
      }

      // A turn stopped before any answer has no message of its own to name.
      const lastMessage = yield* messageBeforeTurns(providerTurnsAfterTarget);
      if (lastMessage !== undefined) return lastMessage;

      return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.providerThread.id,
        cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: no SDK assistant message cursor was recorded for that turn.`,
      });
    }
  }
});

type ClaudeUserContent = SDKUserMessage["message"]["content"];
type ClaudeUserContentBlock = Exclude<ClaudeUserContent, string>[number];

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
type SupportedClaudeImageMimeType = (typeof SUPPORTED_CLAUDE_IMAGE_MIME_TYPES)[number];
const supportedClaudeImageMimeTypes = new Set<string>(SUPPORTED_CLAUDE_IMAGE_MIME_TYPES);

function isSupportedClaudeImageMimeType(
  mimeType: string,
): mimeType is SupportedClaudeImageMimeType {
  return supportedClaudeImageMimeTypes.has(mimeType);
}

/** Where the request stands in `text`, the prompt after `applyClaudePromptEffortPrefix` trimmed it. */
function claudeRequestRange(text: string, request: string | undefined) {
  return {
    start:
      request === undefined
        ? 0
        : Math.max(0, text.length - withoutDeleteCharacters(request).trimEnd().length),
    end: text.length,
  };
}

/** The part of the message that asks for something now, or undefined when all of it does. */
const claudeRequestText = (message: ProviderAdapter.ProviderAdapterV2TurnMessage) =>
  message.requestLength === undefined
    ? undefined
    : message.text.slice(Math.max(0, message.text.length - message.requestLength));

const NAMES_FILE = /(?:^|\s)["'(]?@(?=\S)/u;

/**
 * The prompt as text blocks. Claude attaches the whole file for every `@path` in the last block, so
 * history, notes and reports that name files stand in a block before it. A message that joins a
 * running turn gets no files, and there Claude would put a line between the blocks.
 */
function claudeTextBlocks(
  text: string,
  requestStart: number,
  priority: SDKUserMessage["priority"],
): readonly [string] | readonly [string, string] {
  const lead = text.slice(0, requestStart);
  if (priority !== undefined || !NAMES_FILE.test(lead)) return [text];
  const cutAt = (index: number) => [text.slice(0, index).trimEnd(), text.slice(index)] as const;
  const request = text.slice(requestStart).trim();
  // A block that opens with `/name` would run as a command, without what stands before it.
  if (request.length > 0 && !request.startsWith("/")) return cutAt(requestStart);
  const at = lead.lastIndexOf("@");
  const line = lead.indexOf("\n", at) + 1;
  if (line > 0 && !/^\s*(?:\/|$)/u.test(text.slice(line))) return cutAt(line);
  const behind = at + /^@\/*/u.exec(lead.slice(at))![0].length;
  return cutAt(text.slice(behind).trim().length > 0 ? behind : at);
}

export function makeClaudeUserMessage(input: {
  readonly text: string;
  /** The end of `text` that asks for something now. Only a skill named there is started. */
  readonly request?: string | undefined;
  readonly priority?: SDKUserMessage["priority"];
  readonly skillNames?: ReadonlySet<string>;
  // Claude echoes it as user_message_uuid on the turn that answers it.
  readonly uuid?: SDKUserMessage["uuid"];
}): SDKUserMessage {
  // Claude Code expands a skill only from the LAST text block, and only when
  // `/name` is its first character. A `$skill` chip anywhere in the prompt is
  // therefore split into [leading text, "/name trailing text"] so the CLI
  // runs it natively and the prose around it survives. See ClaudeSkillDispatch.
  const text = withoutDeleteCharacters(input.text);
  const range = claudeRequestRange(text, input.request);
  const dispatch =
    input.skillNames === undefined
      ? undefined
      : planClaudeSkillDispatch(text, input.skillNames, range);
  const blocks = dispatch
    ? [...(dispatch.leadingText === undefined ? [] : [dispatch.leadingText]), dispatch.commandText]
    : claudeTextBlocks(text, range.start, input.priority);
  return {
    type: "user",
    message: {
      role: "user",
      content:
        dispatch === undefined && blocks.length === 1
          ? text
          : blocks.map((part) => ({ type: "text" as const, text: part })),
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  };
}

const encodeClaudeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Never decode streams just to enforce a provider limit. Only accept an explicit,
// uncompressed page tree whose /Count agrees with the visible page objects.
const estimateClaudePdfPages = (bytes: Buffer): number | null => {
  if (bytes.length > 20 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== "%PDF-") return null;
  if (!bytes.subarray(-1024).includes("%%EOF")) return null;
  let pages = 0;
  let count = 0;
  let catalog = false;
  let pageTree = false;
  let previous = "";
  const delimiter = (byte: number) =>
    byte <= 32 || "()<>[]{}/%".includes(String.fromCharCode(byte));
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i]!;
    if (byte === 37) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (byte <= 32) {
      i++;
      continue;
    }
    if (previous === "/Type" && byte !== 47) return null;
    if (previous === "/Kids") {
      if (byte !== 91) return null;
      previous = "";
    }
    if (byte === 40) {
      let depth = 1;
      for (i++; i < bytes.length && depth > 0; i++) {
        if (bytes[i] === 92) i++;
        else if (bytes[i] === 40) depth++;
        else if (bytes[i] === 41) depth--;
      }
      if (depth !== 0) return null;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] !== 60) {
      i = bytes.indexOf(62, i + 1);
      if (i < 0) return null;
      i++;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] === 60) {
      i += 2;
      previous = "";
      continue;
    }
    if (delimiter(byte) && byte !== 47) {
      i++;
      continue;
    }
    const start = i++;
    while (i < bytes.length && !delimiter(bytes[i]!)) i++;
    if (i - start > 64) return null;
    const token = bytes.toString("latin1", start, i);
    if (token.includes("#") || ["/ObjStm", "/XRef", "/Encrypt", "/Prev"].includes(token))
      return null;
    if (token === "stream") {
      i = bytes.indexOf("endstream", i);
      if (i < 0) return null;
      i += 9;
      previous = "";
      continue;
    }
    if (previous === "/Type") {
      if (token === "/Page") pages++;
      if (token === "/Catalog") catalog = true;
      if (token === "/Pages") pageTree = true;
    }
    if (previous === "/Count") {
      if (!/^[1-9]\d{0,8}$/.test(token)) return null;
      let next = i;
      while (next < bytes.length) {
        if (bytes[next]! <= 32) next++;
        else if (bytes[next] === 37) {
          while (next < bytes.length && bytes[next] !== 10 && bytes[next] !== 13) next++;
        } else break;
      }
      // A second scalar is an indirect reference, not a direct page count.
      if (next < bytes.length && !delimiter(bytes[next]!)) return null;
      count = Math.max(count, Number(token));
    }
    previous = token;
  }
  return catalog && pageTree && pages > 0 && count === pages ? pages : null;
};

const NEWLINE = new Uint8Array([0x0a]);

const CLAUDE_ATTACHMENT_MAX_BYTES = 28 * 1024 * 1024;
const CLAUDE_ATTACHMENT_MAX_PAGES = 100;
// Claude keeps the newest messages when it compacts, so they are near the transcript's end.
const CLAUDE_KEPT_MESSAGES_MAX_BYTES = 48 * 1024 * 1024;

function claudeRetainedBudget(entries: ReadonlyArray<object>) {
  let bytesUsed = 0;
  let pagesUsed = 0;
  for (const entry of entries) {
    const attachment = field(entry, "attachment");
    const content =
      field(attachment, "type") === "queued_command"
        ? field(attachment, "prompt")
        : field(entry, "type") === "user"
          ? field(field(entry, "message"), "content")
          : undefined;
    if (typeof content === "string") bytesUsed += Buffer.byteLength(encodeClaudeJson(content));
    if (!Array.isArray(content)) continue;
    const blocks = content.filter((block) => field(block, "type") !== "tool_result");
    if (blocks.length === 0) continue;
    bytesUsed += Buffer.byteLength(encodeClaudeJson(blocks));
    for (const block of blocks) {
      if (field(block, "type") !== "document") continue;
      const data = field(field(block, "source"), "data");
      const pages =
        typeof data === "string" ? estimateClaudePdfPages(Buffer.from(data, "base64")) : null;
      pagesUsed += pages ?? CLAUDE_ATTACHMENT_MAX_PAGES;
    }
  }
  return { bytesUsed, pagesUsed };
}

const makeClaudeAttachmentBudget = (used?: { pagesUsed: number; bytesUsed: number }) => ({
  committed: { pages: used?.pagesUsed ?? 0, bytes: used?.bytesUsed ?? 0 },
  pending: { pages: 0, bytes: 0 },
  compacting: null as { pages: number; bytes: number } | null,
  get remainingPages() {
    return CLAUDE_ATTACHMENT_MAX_PAGES - this.committed.pages - this.pending.pages;
  },
  get remainingBytes() {
    return CLAUDE_ATTACHMENT_MAX_BYTES - this.committed.bytes - this.pending.bytes;
  },
});

const reserveClaudePdfBudget = (
  budget: ReturnType<typeof makeClaudeAttachmentBudget>,
  persist: Effect.Effect<void>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => ({
      budget,
      pages: 0,
      bytes: 0,
      delivered: false,
      dropped: false,
      drop() {
        if (this.dropped) return;
        this.dropped = true;
        if (!this.delivered) return;
        budget.committed.pages = Math.max(0, budget.committed.pages - this.pages);
        budget.committed.bytes = Math.max(0, budget.committed.bytes - this.bytes);
      },
      commit() {
        if (this.delivered || this.dropped) return;
        this.delivered = true;
        budget.pending.pages -= this.pages;
        budget.pending.bytes -= this.bytes;
        budget.committed.pages += this.pages;
        budget.committed.bytes += this.bytes;
      },
    })),
    (reservation) =>
      Effect.sync(() => {
        if (reservation.delivered) return;
        budget.pending.pages -= reservation.pages;
        budget.pending.bytes -= reservation.bytes;
      }).pipe(Effect.andThen(persist)),
  );

const makeClaudeUserMessageWithAttachments = Effect.fnUntraced(function* (input: {
  readonly text: string;
  readonly request: string | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly priority?: SDKUserMessage["priority"];
  readonly uuid?: SDKUserMessage["uuid"];
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
  readonly skillNames: Effect.Effect<ReadonlySet<string>>;
}) {
  // Only a currency sign can start a skill mention. Check before reading the user's
  // settings and every SKILL.md, including on a steer into an already running turn.
  const mayMentionSkill = /\p{Sc}/u.test(input.request ?? input.text);
  if (input.attachments.length === 0) {
    const message = makeClaudeUserMessage({
      text: input.text,
      request: input.request,
      ...(mayMentionSkill ? { skillNames: yield* input.skillNames } : {}),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
    });
    const bytes = Buffer.byteLength(encodeClaudeJson(message.message.content));
    input.pdfReservation.budget.pending.bytes += bytes;
    input.pdfReservation.bytes += bytes;
    return message;
  }

  const text = withoutDeleteCharacters(input.text);
  const textWithAttachmentPaths = providerMessageTextWithAttachmentPaths({
    text,
    attachments: input.attachments,
    resolveAttachmentPath: (attachment) =>
      resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment }),
  });

  const range = claudeRequestRange(text, input.request);
  const dispatch = mayMentionSkill
    ? planClaudeSkillDispatch(textWithAttachmentPaths, yield* input.skillNames, range)
    : undefined;
  const blocks = dispatch
    ? [...(dispatch.leadingText === undefined ? [] : [dispatch.leadingText]), dispatch.commandText]
    : claudeTextBlocks(textWithAttachmentPaths, range.start, input.priority);
  // Images must precede the last text: only there does Claude expand a skill.
  const lastText = blocks.at(-1)!;
  const content: Array<ClaudeUserContentBlock> = [];
  // Base64 adds a third to the payload. Leave room below Anthropic's 32 MB
  // request limit for text, instructions, and SDK framing. The SDK does not
  // expose document/context-window capabilities, so use the 100-page limit
  // that also applies to models with less than a 1M-token context window.
  if (blocks.length > 1) {
    content.push({ type: "text", text: blocks[0]! });
  }

  // Reserve all text and actual image bytes before considering any document,
  // including images that follow it in attachment order.
  const images = new Map<number, ClaudeUserContentBlock>();
  const textBytes = Buffer.byteLength(
    encodeClaudeJson(blocks.map((part) => ({ type: "text", text: part }))),
  );
  input.pdfReservation.budget.pending.bytes += textBytes;
  input.pdfReservation.bytes += textBytes;
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type !== "image") continue;
    if (!isSupportedClaudeImageMimeType(attachment.mimeType)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Unsupported Claude image attachment type '${attachment.mimeType}'`,
      });
    }
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (attachmentPath === null) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Invalid attachment id '${attachment.id}'`,
      });
    }
    const bytes = yield* input.fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: `Failed to read attachment '${attachment.id}'`,
            payload: cause,
          }),
      ),
    );
    const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
    if (retainedBytes > input.pdfReservation.budget.remainingBytes) continue;
    input.pdfReservation.budget.pending.bytes += retainedBytes;
    input.pdfReservation.bytes += retainedBytes;
    const block: ClaudeUserContentBlock = {
      type: "image",
      source: {
        type: "base64",
        media_type: attachment.mimeType,
        data: Buffer.from(bytes).toString("base64"),
      },
    };
    images.set(index, block);
  }
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type === "file") {
      if (
        input.pdfReservation.budget.remainingPages <= 0 ||
        attachment.mimeType.toLowerCase().split(";", 1)[0]?.trim() !== "application/pdf" ||
        ("source" in attachment && attachment.source?._tag === "pasted-text")
      )
        continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment,
      });
      if (attachmentPath === null) continue;
      const remainingBytes = Math.min(
        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        20 * 1024 * 1024,
        Math.floor(((input.pdfReservation.budget.remainingBytes - 1024) * 3) / 4),
      );
      const info = yield* input.fileSystem
        .stat(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (info?.type !== "File" || Number(info.size) > remainingBytes || remainingBytes <= 0)
        continue;
      const bytes = yield* input.fileSystem
        .stream(attachmentPath, { bytesToRead: remainingBytes + 1 })
        .pipe(
          Stream.runCollect,
          Effect.map((chunks) => Buffer.concat(chunks)),
          Effect.orElseSucceed(() => null),
        );
      if (bytes === null || bytes.length > remainingBytes) continue;
      const pageCount = estimateClaudePdfPages(bytes);
      if (pageCount === null) {
        yield* Effect.logDebug("Claude PDF page count is unknown; keeping attachment path-only.");
        continue;
      }
      const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
      if (
        pageCount <= 0 ||
        pageCount > input.pdfReservation.budget.remainingPages ||
        retainedBytes > input.pdfReservation.budget.remainingBytes
      )
        continue;
      input.pdfReservation.budget.pending.pages += pageCount;
      input.pdfReservation.pages += pageCount;
      const block: ClaudeUserContentBlock = {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") },
      };
      input.pdfReservation.budget.pending.bytes += retainedBytes;
      input.pdfReservation.bytes += retainedBytes;
      content.push(block);
      continue;
    }
    const image = images.get(index);
    if (image !== undefined) content.push(image);
  }

  if (lastText.length > 0) content.push({ type: "text", text: lastText });

  return {
    type: "user",
    message: {
      role: "user",
      content,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  } satisfies SDKUserMessage;
});

const sha256Hex = Effect.fnUntraced(function* (crypto: Crypto.Crypto, value: string) {
  return Hex.encode(
    yield* crypto.digest("SHA-256", new TextEncoder().encode(value)).pipe(Effect.orDie),
  );
});

export function isClaudePromptUuid(value: string): value is NonNullable<SDKUserMessage["uuid"]> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value);
}

type ClaudeAssistantContentBlock = SDKAssistantMessage["message"]["content"][number];
type ClaudeToolUseContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  }
>;
type ClaudeAssistantToolResultContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeUserToolResultContentBlock = Extract<
  ClaudeUserContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeToolResultContentBlock =
  | ClaudeAssistantToolResultContentBlock
  | ClaudeUserToolResultContentBlock;
type ClaudeTypedToolResultContentBlock = Exclude<
  ClaudeToolResultContentBlock,
  { readonly type: "mcp_tool_result" | "tool_result" }
>;
type ClaudeTypedToolResultContent = ClaudeTypedToolResultContentBlock["content"];
type ClaudeToolResultOutput =
  | Extract<ClaudeToolResultContentBlock, { readonly type: "tool_result" }>["content"]
  | Extract<ClaudeToolResultContentBlock, { readonly type: "mcp_tool_result" }>["content"]
  | ClaudeTypedToolResultContent;

function assertNever(value: never): never {
  throw new Error(`Unhandled Claude SDK variant: ${jsonStringifyForTool(value)}`);
}

const ClaudeRuntimeSandboxPolicyKind = Schema.Struct({
  type: Schema.Literals(["dangerFullAccess", "externalSandbox", "readOnly", "workspaceWrite"]),
});
type ClaudeRuntimeSandboxPolicy = typeof ClaudeRuntimeSandboxPolicyKind.Type;
type ClaudeRuntimeSandboxPolicyKindName = ClaudeRuntimeSandboxPolicy["type"];
const isClaudeRuntimeSandboxPolicyKind = Schema.is(ClaudeRuntimeSandboxPolicyKind);

const ClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.Struct({
  type: Schema.Literal("readOnly"),
  access: Schema.Struct({
    type: Schema.Literal("fullAccess"),
  }),
});
const isClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.is(
  ClaudeRuntimeReadOnlyFullAccessSandboxPolicy,
);

function sandboxPolicyKindForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): ClaudeRuntimeSandboxPolicyKindName | undefined {
  return runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeSandboxPolicyKind(runtimePolicy.sandboxPolicy)
    ? runtimePolicy.sandboxPolicy.type
    : undefined;
}

function readOnlyPolicyAllowsGlobalReads(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): boolean {
  return (
    runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeReadOnlyFullAccessSandboxPolicy(runtimePolicy.sandboxPolicy)
  );
}

function permissionModeForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): PermissionMode {
  if (runtimePolicy.interactionMode === "plan") {
    return "plan";
  }
  if (runtimePolicy.approvalPolicy === "never") {
    switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
      case "readOnly":
        return "dontAsk";
      case "dangerFullAccess":
      case "externalSandbox":
        return "bypassPermissions";
      case "workspaceWrite":
      case undefined:
        return runtimePolicy.runtimeMode === "approval-required"
          ? "dontAsk"
          : runtimePolicy.runtimeMode === "auto-accept-edits"
            ? "acceptEdits"
            : "bypassPermissions";
    }
  }
  if (runtimePolicy.approvalPolicy !== undefined && runtimePolicy.approvalPolicy !== "never") {
    return "default";
  }

  switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
    case "readOnly":
      return "dontAsk";
    case "dangerFullAccess":
      return runtimePolicy.runtimeMode === "approval-required" ? "default" : "bypassPermissions";
    case "externalSandbox":
    case "workspaceWrite":
    case undefined:
      break;
  }

  switch (runtimePolicy.runtimeMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
  }
}

export interface ClaudeRuntimeQueryPolicy {
  readonly permissionMode: PermissionMode;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly allowDangerouslySkipPermissions?: true;
  readonly installPermissionCallback: boolean;
}

export function claudeRuntimeQueryPolicyForRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): ClaudeRuntimeQueryPolicy {
  const permissionMode = permissionModeForClaudeRuntimePolicy(runtimePolicy);
  const readOnlyTools =
    sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly"
      ? CLAUDE_READ_ONLY_ALLOWED_TOOLS
      : undefined;
  const allowedTools =
    readOnlyTools !== undefined && readOnlyPolicyAllowsGlobalReads(runtimePolicy)
      ? readOnlyTools
      : undefined;
  // Auto and acceptEdits return tools their native review did not approve.
  const installPermissionCallback =
    permissionMode === "auto" ||
    (runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" ||
        runtimePolicy.runtimeMode === "auto-accept-edits"
      : runtimePolicy.approvalPolicy !== "never");

  if (permissionMode === "plan") {
    return {
      permissionMode,
      ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      installPermissionCallback,
    };
  }

  return {
    permissionMode,
    ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    installPermissionCallback,
  };
}

function shouldInstallClaudePermissionCallback(policy: ClaudeRuntimeQueryPolicy): boolean {
  return policy.installPermissionCallback;
}

// Whether a tool's permission callback must ask the user before answering.
function requiresClaudeApproval(context: ActiveClaudeTurnContext): boolean {
  return shouldInstallClaudePermissionCallback(
    claudeRuntimeQueryPolicyForRuntimePolicy(context.input.runtimePolicy),
  );
}

function claudeRuntimeQueryPolicyKey(policy: ClaudeRuntimeQueryPolicy): string {
  return JSON.stringify({
    permissionMode: policy.permissionMode,
    tools: policy.tools,
    allowedTools: policy.allowedTools,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    installPermissionCallback: policy.installPermissionCallback,
  });
}

// Live-query reuse must key on the effective allowlist (including the
// MCP-derived pre-approvals), not just the runtime policy: policies that
// share a policy key can still differ in MCP pre-approvals.
export function claudeEffectiveQueryPolicyKey(
  queryPolicy: ClaudeRuntimeQueryPolicy,
  mcpOverrides: {
    readonly allowedTools?: ReadonlyArray<string>;
    readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
    readonly sdkSettings?: ClaudeSdkSettings;
  },
): string {
  return JSON.stringify({
    runtimePolicy: claudeRuntimeQueryPolicyKey({
      ...queryPolicy,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
    }),
    mcpServers: mcpOverrides.mcpServers,
    // Skill switches load at process start, so a change reopens the query.
    sdkSettings: mcpOverrides.sdkSettings,
  });
}
export { classifyClaudeNativeTool };

function providerRequestKindFromClaudeTool(toolName: string): ProviderRequestKind {
  return classifyClaudeNativeTool(toolName).requestKind;
}

function isClaudeWebSearchOutput(output: unknown): output is WebSearchOutput {
  return (
    typeof output === "object" &&
    output !== null &&
    typeof Reflect.get(output, "query") === "string" &&
    Array.isArray(Reflect.get(output, "results")) &&
    typeof Reflect.get(output, "durationSeconds") === "number"
  );
}

const ClaudeNativeToolInputRecord = Schema.Record(Schema.String, Schema.Unknown);
type ClaudeNativeToolInputRecord = typeof ClaudeNativeToolInputRecord.Type;
const isClaudeNativeToolInputRecord = Schema.is(ClaudeNativeToolInputRecord);

type ClaudeNativeToolInput =
  | {
      readonly type: "record";
      readonly value: ClaudeNativeToolInputRecord;
    }
  | {
      readonly type: "non_record";
      readonly value: unknown;
    };

const EMPTY_CLAUDE_NATIVE_TOOL_INPUT = {
  type: "record",
  value: {},
} satisfies ClaudeNativeToolInput;

function claudeNativeToolInputFromUnknown(input: unknown): ClaudeNativeToolInput {
  return isClaudeNativeToolInputRecord(input)
    ? { type: "record", value: input }
    : { type: "non_record", value: input };
}

function claudeNativeToolInputFromRecord(input: Record<string, unknown>): ClaudeNativeToolInput {
  return { type: "record", value: input };
}

function claudeNativeToolInputValue(input: ClaudeNativeToolInput): unknown {
  return input.value;
}

function inputRecordValue(input: ClaudeNativeToolInput, key: string): unknown {
  return input.type === "record" ? input.value[key] : undefined;
}

function firstStringInputField(
  input: ClaudeNativeToolInput,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = inputRecordValue(input, key);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function jsonStringifyForTool(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value) ?? String(value);
}

function commandInputFromClaudeTool(toolName: string, input: ClaudeNativeToolInput): string {
  if (input.type === "record" && Object.keys(input.value).length === 0) return "";
  return (
    firstStringInputField(input, ["command", "cmd", "script"]) ??
    `${toolName}: ${jsonStringifyForTool(claudeNativeToolInputValue(input))}`
  );
}

// Opaque non-subagent background work admitted onto the Waiting roster, by
// Claude SDK `task_type`, and the kind the roster names it by. Subagents
// project through the normal subagent lifecycle and must not be
// double-counted when background_tasks_changed includes them.
const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([
  ["local_bash", "command"],
  // An MCP call Claude Code moved to the background.
  ["mcp_task", "background_task"],
]);

function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  // Claude runs a Monitor as a local_bash task, so only the Monitor tool call
  // that started it tells it apart from a background Bash command.
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  readonly parentTaskId: unknown;
}): OrchestrationV2PendingBackgroundTask {
  const task = {
    taskId: input.taskId,
    ...(input.description?.trim() ? { description: input.description } : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim()
      ? { parentTaskId: input.parentTaskId.trim() }
      : {}),
  };
  const kind = input.startedByMonitor
    ? "monitor"
    : ((input.taskType === null
        ? undefined
        : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task");
  // Claude Code reports every background command's exit to the agent, which starts its
  // next turn, so the chat waits on it like any other work the agent will hear back from.
  return kind === "command" ? { ...task, kind, wakesAgent: true } : { ...task, kind };
}

function claudeTaskTypeFromSdkMessage(message: SDKMessage): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const taskType = Reflect.get(message, "task_type");
  return typeof taskType === "string" ? taskType : null;
}

function isClaudeNonSubagentTask(message: SDKMessage): boolean {
  return isClaudeOpaqueBackgroundTaskType(claudeTaskTypeFromSdkMessage(message));
}

function isClaudeBackgroundTasksChangedMessage(message: SDKMessage): boolean {
  return (
    message.type === "system" &&
    // Undeclared SDK subtype: full roster snapshot of live background tasks.
    (message.subtype as string) === "background_tasks_changed"
  );
}

// Claude opens every turn it runs with a root `init` frame. Outside a SSHCode turn
// that turn is a wake, and `init` comes 20-110 ms after the notification that
// caused it but seconds before its first output (model thinking time).
function isClaudeTurnStartMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

// A line Claude Code's own terminal prints between replies: a hook's block, a switch to the
// fallback model, a reply restarted by a safeguard. The CLI sends kinds its SDK does not
// declare, so any system frame carrying text counts unless it is known to say nothing new.
function claudeStatusLine(message: SDKMessage): string | null {
  // `/clear`, or its other names `/reset` and `/new`.
  if (message.type === "conversation_reset")
    return "Claude starts fresh. It no longer sees the messages above.";
  if (message.type !== "system") return null;
  // The failed turn already carries this refusal.
  if (message.subtype === "model_refusal_no_fallback") return null;
  // Claude's terminal shows this level only in its transcript view.
  if (message.subtype === "informational" && message.level === "info") return null;
  // The raw text of a blocked prompt repeats the prompt, which the chat still shows.
  const outcome = Reflect.get(message, "prompt_submit_outcome");
  if (field(outcome, "kind") === "blocked_by_hook") {
    const reason = text(field(outcome, "reason"));
    return reason ? `Your hook blocked this message: ${reason}` : "Your hook blocked this message.";
  }
  return text(Reflect.get(message, "content")) ?? null;
}

const HOOK_REASON_MAX_LENGTH = 300;

/** What a hook said, short enough for a line in the chat. */
function claudeHookReason(output: string, fallback: string): string {
  const reason = output.trim() || fallback;
  return reason.length > HOOK_REASON_MAX_LENGTH
    ? `${reason.slice(0, HOOK_REASON_MAX_LENGTH)}…`
    : reason;
}

/**
 * Why Claude goes on after its answer: a Stop hook sent it back to work. A goal's own check looks
 * the same, and the goal already shows it.
 */
function claudeStopHookNotice(
  message: SDKMessage,
  goal: OrchestrationV2ProviderGoal | null,
): string | null {
  if (
    message.type !== "user" ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic !== true
  )
    return null;
  const feedback = textFromClaudeContent(message.message.content);
  if (goal !== null && feedback.startsWith(claudeGoalCheckPrefix(goal))) return null;
  // Each hook's command comes before its words, unless the hook answered in JSON.
  const said = /^Stop hook feedback:\n(?:\[[\s\S]*?\]: )?([\s\S]*)$/
    .exec(feedback)?.[1]
    ?.replace(/^\[[^\n]*?\]: /gmu, "");
  return said === undefined
    ? null
    : `Your Stop hook kept Claude working: ${claudeHookReason(said, "it gave no reason")}`;
}

/**
 * A hook that broke, which stops nothing. Claude reports only those that run as a chat opens,
 * before its first turn.
 */
function claudeHookFailure(message: SDKMessage): string | null {
  return message.type === "system" &&
    message.subtype === "hook_response" &&
    message.outcome === "error"
    ? `Your ${message.hook_event} hook failed: ${claudeHookReason(
        message.stderr || message.output,
        message.exit_code === undefined
          ? "it did not finish"
          : `exited with code ${message.exit_code}`,
      )}`
    : null;
}

// Each turn opens with the state of every MCP server. Waiting for a sign-in counts only for a
// server SSHCode gave Claude ("dynamic"): account connectors and plugins the user never set up
// report that in every chat.
function claudeMcpServerStates(message: SDKMessage): ReadonlyArray<{
  readonly name: string;
  readonly failed: boolean;
  readonly needsSignIn: boolean;
}> {
  if (message.type !== "system" || message.subtype !== "init") return [];
  return (message.mcp_servers ?? []).map((server) => {
    const needsSignIn = server.status === "needs-auth" && server.source === "dynamic";
    return { name: server.name, failed: needsSignIn || server.status === "failed", needsSignIn };
  });
}

/**
 * Whether a frame only closes tasks that an earlier process left open. A resumed Claude does that
 * before its first prompt: a note per task, then an `init` and an empty result for each. It runs
 * no turn for them, although an `init` is otherwise how Claude waking up begins.
 */
function closesOldTasks(live: ClaudeLiveQueryContext, message: SDKMessage): boolean {
  if (live.lastTurn !== null) return false;
  if (
    message.type === "system" &&
    message.subtype === "task_notification" &&
    // Newer than the SDK's own list.
    (message.reason as string | undefined) === "unfinished_at_resume"
  ) {
    live.closedOldTasks = true;
    return false;
  }
  return (
    live.closedOldTasks === true &&
    (isClaudeTurnStartMessage(message) ||
      (isClaudeTaskNotificationOriginResult(message) && message.num_turns === 0))
  );
}

// The CLI answers a control request such as setModel with a replayed local-command user frame.
// It belongs to no turn, so on an idle session it is not the start of a wake.
function isClaudeLocalCommandEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  const content = message.message.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

// A rejected --resume exits without starting a background turn.
function isClaudeConversationNotFoundResult(message: SDKMessage): boolean {
  return (
    message.type === "result" &&
    message.subtype !== "success" &&
    message.errors.some((error) => error.startsWith("No conversation found with session ID:"))
  );
}

function claudePendingBackgroundTasksFromRoster(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return Array.from(roster.values());
}

function parseClaudeBackgroundTaskEntry(
  entry: unknown,
  monitorTasks: ReadonlyMap<string, unknown>,
): OrchestrationV2PendingBackgroundTask | null {
  if (entry === null || typeof entry !== "object") {
    return null;
  }
  const taskId = Reflect.get(entry, "task_id");
  if (typeof taskId !== "string" || taskId.length === 0) {
    return null;
  }
  const rawTaskType = Reflect.get(entry, "task_type");
  const taskType = typeof rawTaskType === "string" ? rawTaskType : null;
  // Mirror the incremental path: only opaque non-subagent types currently
  // supported for Waiting. Subagent/agent entries stay on the subagent path.
  if (!isClaudeOpaqueBackgroundTaskType(taskType)) {
    return null;
  }
  const description = Reflect.get(entry, "description");
  return claudePendingBackgroundTask({
    taskId,
    taskType,
    parentTaskId: Reflect.get(entry, "parent_task_id"),
    startedByMonitor: monitorTasks.has(taskId),
    description: typeof description === "string" ? description : undefined,
  });
}

function fileNameFromClaudeTool(toolName: string, input: ClaudeNativeToolInput): string {
  return (
    firstStringInputField(input, ["file_path", "notebook_path", "path", "filename", "fileName"]) ??
    `${toolName} result`
  );
}

type ClaudeNativeToolOutput =
  | {
      readonly type: "none";
    }
  | {
      readonly type: "content_block";
      readonly value: ClaudeToolResultOutput;
    }
  | {
      readonly type: "structured_tool_use_result";
      readonly value: unknown;
      readonly fallbackValue?: ClaudeToolResultOutput;
    };

const NO_CLAUDE_NATIVE_TOOL_OUTPUT = { type: "none" } satisfies ClaudeNativeToolOutput;

function claudeNativeToolOutputFromToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeNativeToolOutput {
  const value = outputFromClaudeToolResult(toolResult);
  return value === undefined ? NO_CLAUDE_NATIVE_TOOL_OUTPUT : { type: "content_block", value };
}

function claudeNativeToolOutputFromStructuredResult(input: {
  readonly structuredOutput: unknown;
  readonly fallbackValue?: ClaudeToolResultOutput;
}): ClaudeNativeToolOutput {
  return {
    type: "structured_tool_use_result",
    value: input.structuredOutput,
    ...(input.fallbackValue === undefined ? {} : { fallbackValue: input.fallbackValue }),
  };
}

function claudeNativeToolOutputValue(output: ClaudeNativeToolOutput): unknown | undefined {
  switch (output.type) {
    case "none":
      return undefined;
    case "content_block":
    case "structured_tool_use_result":
      return output.value;
    default:
      return assertNever(output);
  }
}

function claudeNativeToolOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  return typeof value === "string" ? value : value === undefined ? "" : jsonStringifyForTool(value);
}

/**
 * Bash results arrive as `{ stdout, stderr, interrupted, ... }`; keep only the
 * text. A background run has empty streams, so keep its acknowledgement instead.
 */
function claudeCommandOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    const stdout = Reflect.get(value, "stdout");
    const stderr = Reflect.get(value, "stderr");
    if (typeof stdout === "string" || typeof stderr === "string") {
      const out = typeof stdout === "string" && stdout.trim().length > 0 ? stdout : "";
      const err = typeof stderr === "string" && stderr.trim().length > 0 ? stderr : "";
      // Claude trims each stream's trailing newline, so stderr may need one to start its line.
      const text =
        out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
      if (text.length > 0) return text;
      return output.type === "structured_tool_use_result" && output.fallbackValue !== undefined
        ? claudeSubagentResultText({ type: "content_block", value: output.fallbackValue })
        : "";
    }
  }
  return claudeNativeToolOutputText(output);
}

/** WebFetch results arrive as `{ result, url, code, bytes, ... }`; only `result` is about the page. */
function claudeWebFetchOutputText(output: ClaudeNativeToolOutput): string {
  return (
    text(field(claudeNativeToolOutputValue(output), "result")) ?? claudeNativeToolOutputText(output)
  );
}

/**
 * A subagent's report without the blocks Claude Code adds after it. Claude Code
 * appends notes for the parent agent (a page reader's "[Harness note, not part
 * of the agent's report: ...]") and counts them in `harnessTailCount`. The
 * parent model still gets them from Claude Code; a person reading the
 * subagent's chat should see only what the subagent wrote. Only that count is
 * trusted, never the note's wording, which a fetched page could imitate.
 */
export function claudeSubagentReportBlocks(value: unknown): ReadonlyArray<unknown> | undefined {
  const content = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && "content" in value
      ? value.content
      : undefined;
  if (!Array.isArray(content)) return undefined;
  const tail =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Reflect.get(value, "harnessTailCount")
      : undefined;
  return typeof tail === "number" && Number.isInteger(tail) && tail > 0 && tail < content.length
    ? content.slice(0, content.length - tail)
    : content;
}

// Claude Code wraps a foreground Agent result in notes for the parent model, not the report: the
// tools it used, a hand-back frame that indents each report line by two spaces, and a trailer.
const CLAUDE_TOOLS_USED_NOTE =
  /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const CLAUDE_HAND_BACK_FRAME =
  /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/;
const CLAUDE_USAGE_TRAILER = /(?:^|\n)<usage>[^<]*<\/usage>\s*$/;
const CLAUDE_AGENT_ID_TRAILER =
  /(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/;

function claudeSubagentResultText(output: ClaudeNativeToolOutput): string {
  const unwrapped = claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .replace(CLAUDE_USAGE_TRAILER, "")
    .replace(CLAUDE_AGENT_ID_TRAILER, "");
  const report = unwrapped.replace(CLAUDE_HAND_BACK_FRAME, "");
  return report === unwrapped ? report : report.replace(/^ {2}/gm, "");
}

/**
 * In Auto mode a subagent hands its report to the lead as a message of its own (SubagentHandback).
 * Where the report used to be, Claude Code then only tells the lead to read it there.
 */
function claudeHandedBackReport(source: unknown): string | undefined {
  return text(field(field(source, "handbackReport") ?? field(source, "handback_report"), "text"));
}

/** What a task that ended reported. */
function claudeTaskReport(message: SDKTaskNotificationMessage): string {
  return claudeHandedBackReport(message) ?? message.summary;
}

function claudeSubagentRawResultText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  const report = claudeHandedBackReport(value);
  if (report !== undefined) return report;
  const content = claudeSubagentReportBlocks(value);
  if (content !== undefined) {
    const text = content
      .flatMap((part) =>
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string"
          ? [part.text]
          : [],
      )
      .join("\n");
    if (text.length > 0) {
      return text;
    }
  }
  return claudeNativeToolOutputText(output);
}

/**
 * Claude's TaskOutput waits on a background task (a shell or an agent) until it ends or its
 * timeout, 30 s unless set, when it blocks (the default). Lists show the lead waiting meanwhile.
 */
function claudeTaskOutputWait(
  toolName: string,
  toolInput: ClaudeNativeToolInput,
  startedAt: DateTime.Utc,
): { readonly wait?: OrchestrationV2TurnItemWait } {
  if (toolName !== "TaskOutput") return {};
  const value = claudeNativeToolInputValue(toolInput);
  if (typeof value !== "object" || value === null || Reflect.get(value, "block") === false)
    return {};
  const timeout = Reflect.get(value, "timeout");
  const ms =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0 ? timeout : 30_000;
  const until = DateTime.make(DateTime.toEpochMillis(startedAt) + ms);
  return Option.isSome(until) ? { wait: { until: DateTime.formatIso(until.value) } } : {};
}

function isClaudeSubagentAsyncLaunchAck(output: ClaudeNativeToolOutput): boolean {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    if ("isAsync" in value && value.isAsync === true) {
      return true;
    }
    if (
      "status" in value &&
      (value.status === "async_launched" || value.status === "remote_launched")
    ) {
      return true;
    }
  }
  // A framed foreground report may itself start with this text; only the bare ACK counts.
  return claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .startsWith("Async agent launched successfully.");
}

function webSearchPatternsFromClaudeTool(input: {
  readonly toolInput: ClaudeNativeToolInput;
  readonly output: ClaudeNativeToolOutput;
}): ReadonlyArray<string> {
  const output = claudeNativeToolOutputValue(input.output);
  const pattern =
    firstStringInputField(input.toolInput, ["query", "url", "pattern"]) ??
    (isClaudeWebSearchOutput(output) ? output.query : undefined);
  return pattern === undefined || pattern.trim().length === 0 ? [] : [pattern];
}

function webSearchResultsFromClaudeOutput(
  output: ClaudeNativeToolOutput,
): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const value = claudeNativeToolOutputValue(output);
  if (!isClaudeWebSearchOutput(value)) {
    return [];
  }

  return value.results.flatMap((result) => {
    if (typeof result === "string") {
      return [];
    }
    return result.content.map((content) => ({
      title: content.title,
      url: content.url,
    }));
  });
}

function claudeApprovalTarget(
  toolName: string,
  input: Record<string, unknown>,
  fallback?: string,
): string {
  for (const key of [
    "command",
    "cmd",
    "script",
    "file_path",
    "filePath",
    "notebook_path",
    "path",
    "filename",
    "fileName",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  if (fallback) return fallback;
  const serialized = jsonStringifyForTool(input);
  return serialized.length <= 400
    ? `${toolName}: ${serialized}`
    : `${toolName}: ${serialized.slice(0, 397)}...`;
}

/** What Claude wants to do and why it asks, such as a hook's own words or a deletion it found dangerous. */
export function claudeApprovalPrompt(
  toolName: string,
  input: Record<string, unknown>,
  fallback?: string,
  decisionReason?: string,
): string {
  const target = claudeApprovalTarget(toolName, input, fallback ?? decisionReason);
  const reason = decisionReason?.trim();
  // Claude Code sends this for every command no rule allows, so it says nothing new.
  return !reason || reason === target || reason === "This command requires approval"
    ? target
    : `${target}\nReason: ${reason}`;
}

/** A server tool newer than the SDK's own list: Claude Code passes its result on as it came. */
function newerClaudeToolResult(toolResult: never): {
  readonly type: string;
  readonly content?: ClaudeToolResultOutput;
} {
  return toolResult;
}

function outputFromClaudeToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeToolResultOutput | undefined {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.content;
    case "mcp_tool_result":
      return toolResult.content;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return toolResult.content;
    default:
      return newerClaudeToolResult(toolResult).content;
  }
}

function isClaudeTypedToolResultErrorContent(content: ClaudeTypedToolResultContent): boolean {
  if (Array.isArray(content)) {
    return false;
  }

  switch (content.type) {
    case "bash_code_execution_tool_result_error":
    case "code_execution_tool_result_error":
    case "text_editor_code_execution_tool_result_error":
    case "tool_search_tool_result_error":
    case "web_fetch_tool_result_error":
    case "web_search_tool_result_error":
      return true;
    default:
      return false;
  }
}

function isClaudeToolResultError(toolResult: ClaudeToolResultContentBlock): boolean {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.is_error === true;
    case "mcp_tool_result":
      return toolResult.is_error;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return isClaudeTypedToolResultErrorContent(toolResult.content);
    default:
      return (
        text(field(newerClaudeToolResult(toolResult).content, "type"))?.endsWith("_error") === true
      );
  }
}

function toolNameFromClaudeToolResult(toolResult: ClaudeToolResultContentBlock): string {
  switch (toolResult.type) {
    case "bash_code_execution_tool_result":
      return "bash_code_execution";
    case "code_execution_tool_result":
      return "code_execution";
    case "advisor_tool_result":
      return "advisor";
    case "mcp_tool_result":
      return "mcp_tool";
    case "text_editor_code_execution_tool_result":
      return "text_editor_code_execution";
    case "tool_result":
      return "tool";
    case "tool_search_tool_result":
      return "tool_search";
    case "web_fetch_tool_result":
      return "web_fetch";
    case "web_search_tool_result":
      return "web_search";
    default:
      return newerClaudeToolResult(toolResult).type.replace(/_tool_result$/, "");
  }
}

function isClaudeAssistantToolResultContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeAssistantToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeUserToolResultContentBlock(
  part: ClaudeUserContentBlock,
): part is ClaudeUserToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeToolUseContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeToolUseContentBlock {
  return (
    "id" in part &&
    typeof part.id === "string" &&
    "name" in part &&
    typeof part.name === "string" &&
    "input" in part
  );
}

function claudeToolUseBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolUseContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeToolUseContentBlock);
}

type ClaudeToolPresentation = ReturnType<typeof mcpToolPresentation>;

function claudeToolPresentationsFromAssistantMessage(
  message: SDKMessage,
): ReadonlyMap<string, ClaudeToolPresentation> {
  const presentations = new Map<string, ClaudeToolPresentation>();
  const meta = message.type === "assistant" ? Reflect.get(message, "tool_use_meta") : undefined;
  if (!Array.isArray(meta)) return presentations;
  const toolNames = new Map(
    claudeToolUseBlocksFromAssistantMessage(message).map((tool) => [
      tool.id,
      tool.name.replace(/^mcp__claude_ai_/u, "mcp__"),
    ]),
  );
  for (const entry of meta) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = normalizeMcpText(Reflect.get(entry, "id"), 512);
    if (id === undefined) continue;
    presentations.set(
      id,
      mcpToolPresentation({
        toolName: toolNames.get(id),
        title: Reflect.get(entry, "display_name"),
        serverDisplayName: Reflect.get(entry, "server_display_name"),
        iconUrl: Reflect.get(entry, "icon_url"),
      }),
    );
  }
  return presentations;
}

function claudeToolResultBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeAssistantToolResultContentBlock);
}

function claudeToolResultBlocksFromUserMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "user" || typeof message.message.content === "string") {
    return [];
  }
  return message.message.content.filter(isClaudeUserToolResultContentBlock).filter(
    // A fork starts with a stand-in result for the call that launched it, which still runs.
    (block) => block.tool_use_id !== message.parent_tool_use_id,
  );
}

function claudeToolResultEntriesFromMessage(message: SDKMessage): ReadonlyArray<{
  readonly toolResult: ClaudeToolResultContentBlock;
  readonly output: ClaudeNativeToolOutput;
}> {
  const assistantResults = claudeToolResultBlocksFromAssistantMessage(message).map(
    (toolResult) => ({ toolResult, output: claudeNativeToolOutputFromToolResult(toolResult) }),
  );
  const userResults = claudeToolResultBlocksFromUserMessage(message);
  const structuredOutput =
    message.type === "user" && userResults.length === 1 ? message.tool_use_result : undefined;
  return [
    ...assistantResults,
    ...userResults.map((toolResult) => ({
      toolResult,
      output:
        structuredOutput === undefined
          ? claudeNativeToolOutputFromToolResult(toolResult)
          : claudeNativeToolOutputFromStructuredResult({
              structuredOutput,
              fallbackValue: outputFromClaudeToolResult(toolResult),
            }),
    })),
  ];
}

// These wire fields are not yet declared by the SDK's SDKUserMessage type.
const ClaudeToolResultMetadata = Schema.Struct({
  tool_result_meta: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      non_execution_kind: Schema.optional(Schema.NullOr(Schema.String)),
      stop_kind: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const isClaudeToolResultMetadata = Schema.is(ClaudeToolResultMetadata);

function claudeToolResultMeta(message: SDKMessage, toolUseId: string) {
  return isClaudeToolResultMetadata(message)
    ? message.tool_result_meta.find((meta) => meta.id === toolUseId)
    : undefined;
}

function claudeToolNonExecutionKind(message: SDKMessage, toolUseId: string) {
  return claudeToolResultMeta(message, toolUseId)?.non_execution_kind ?? undefined;
}

/** Whether a Stop ended this call. Newer Claude Code tells a call that was running apart. */
function isClaudeToolStopped(message: SDKMessage, toolUseId: string) {
  const meta = claudeToolResultMeta(message, toolUseId);
  return (meta?.stop_kind ?? meta?.non_execution_kind) === "user-rejected";
}

function parentToolUseIdFromSdkMessage(message: SDKMessage): string | null {
  return message.type === "assistant" || message.type === "user"
    ? message.parent_tool_use_id
    : null;
}

export function permissionResultFromDecision(input: {
  readonly toolName: string;
  readonly decision: ProviderApprovalDecision;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions?: Parameters<CanUseTool>[2]["suggestions"];
}): PermissionResult {
  if (input.decision === "accept" || input.decision === "acceptForSession") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification:
        input.decision === "acceptForSession" ? "user_permanent" : "user_temporary",
      ...(input.decision === "acceptForSession"
        ? {
            updatedPermissions: toSessionPermissionUpdates(input.toolName, input.suggestions),
          }
        : {}),
    };
  }

  return {
    behavior: "deny",
    message:
      input.decision === "cancel"
        ? "User cancelled tool execution."
        : "User declined tool execution.",
    toolUseID: input.toolUseID,
    decisionClassification: "user_reject",
    ...(input.decision === "cancel" ? { interrupt: true } : {}),
  };
}

function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const updates = (suggestions ?? []).map((suggestion): PermissionUpdate => ({
    ...suggestion,
    destination: "session",
  }));
  if (updates.length > 0) {
    return updates;
  }
  return [
    {
      type: "addRules",
      rules: [{ toolName }],
      behavior: "allow",
      destination: "session",
    },
  ];
}

/** Ends with `value` once Claude withdraws the request that `signal` belongs to. */
const abortedClaudeRequest = <A>(signal: AbortSignal, value: A) =>
  Effect.callback<A>((resume) => {
    const abort = () => resume(Effect.succeed(value));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });

export const awaitClaudeApprovalDecision = Effect.fn("awaitClaudeApprovalDecision")(function* (
  decision: Deferred.Deferred<ProviderApprovalDecision>,
  signal: AbortSignal,
) {
  return yield* Effect.raceFirst(
    Deferred.await(decision),
    abortedClaudeRequest<ProviderApprovalDecision>(signal, "cancel"),
  );
});

const awaitClaudeUserInputAnswers = Effect.fn("awaitClaudeUserInputAnswers")(function* (
  answers: Deferred.Deferred<ProviderUserInputAnswers>,
  signal: AbortSignal,
) {
  return yield* Effect.raceFirst(
    Deferred.await(answers),
    abortedClaudeRequest<ProviderUserInputAnswers>(signal, {}),
  );
});

/**
 * First user-facing error from a non-success result. "[ede_diagnostic] ..."
 * entries are CLI-internal telemetry (the CLI hides them from its own UI too),
 * so they must never become the error banner (#5557).
 */
function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = "errors" in result && Array.isArray(result.errors) ? result.errors : [];
  if (result.subtype === "success" && !result.is_error) {
    return undefined;
  }
  return errors.find(
    (error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]"),
  );
}

// Startup failures the CLI always reports as a result, which are handled as one. It reports the
// others only when CLAUDE_CODE_STARTUP_FAILURE_RESULTS asks, and exits right after.
const CLAUDE_UNREQUESTED_STARTUP_RESULTS: ReadonlySet<string> = new Set([
  "config_file_invalid",
  "org_config_refused",
  "org_config_required_unavailable",
  "org_signin_ended",
  "resume_target_not_found",
  "sandbox_required_unavailable",
]);

/** Why the CLI is about to exit instead of starting, or undefined for any other message. */
export function claudeStartupFailure(message: SDKMessage): string | undefined {
  if (
    message.type !== "result" ||
    message.subtype === "success" ||
    message.startup_failure_reason === undefined ||
    CLAUDE_UNREQUESTED_STARTUP_RESULTS.has(message.startup_failure_reason)
  )
    return undefined;
  const reason = resultUserFacingError(message);
  if (!reason) return undefined;
  if (message.startup_failure_reason !== "proxy_invalid") return reason;
  // Older versions, 2.1.326 among them, quote the address here, password included.
  const setting = /^Invalid proxy URL in (\w+):/.exec(reason)?.[1] ?? "The proxy setting";
  return `${setting} is not a valid proxy address. Set it to a complete one, such as http://proxy.example.com:8080/, with special characters in the name or password percent-encoded, then restart SSHCode.`;
}

/**
 * The CLI's own reason from an "API Error: …" result, for the error banner.
 * A model's safety refusal arrives this way too (Fable 5.1's safeguards flag
 * some security-flavoured tasks); calling it "repeated API errors" sent agents
 * retrying the same model. Status-code JSON keeps the generic wording. Known errors come as a
 * sentence of their own, such as "Credit balance is too low".
 */
export function apiErrorResultReason(result: string): string | undefined {
  const text = result.trim();
  const reason = (
    /^API Error\b/.test(text)
      ? /^API Error: (?:\d{3} (?![^\n]*[{[]))?([^\n]+)/.exec(text)?.[1]
      : text
          .split("\n", 1)[0]!
          .replace(/ Run \S+ to pick a different model\.$/, " Choose another model.")
  )?.trim();
  if (!reason || /^\d{3}\b/.test(reason)) return undefined;
  const refusal = /^(.+?)'s safeguards flagged/i.exec(reason);
  if (refusal) {
    const details = /\nDetails: `?\[?([^\]`\n]+)\]?`?/.exec(result)?.[1];
    return `${refusal[1]}'s safeguards flagged this request${details ? ` (${details})` : ""}. Rephrase it or use another model.`;
  }
  return reason.length > 300 ? `${reason.slice(0, 300)}…` : reason;
}

/** The chat has grown past what the model can take. `MediaLimitRecoveryWorker` compacts it. */
export const CLAUDE_CONTEXT_FULL_MESSAGE =
  "Claude stopped: the prompt exceeds the model's context window.";

function terminalResultError(
  reason: SDKResultMessage["terminal_reason"],
  failureHint?: string,
  usageLimited = false,
): string | undefined {
  switch (reason) {
    case "api_error":
      return failureHint ?? "Claude gave up after repeated API errors.";
    case "malformed_tool_use_exhausted":
      return "Claude gave up after repeated malformed tool calls.";
    case "budget_exhausted":
      return "Claude stopped: the turn's token budget was exhausted.";
    case "structured_output_retry_exhausted":
      return "Claude could not produce the requested structured output.";
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available.";
    case "turn_setup_failed":
      return "Claude could not start the turn.";
    case "blocking_limit":
      if (usageLimited) return "Claude stopped: a usage limit blocked the request.";
      // This tag also covers account and credit limits. Only an explicit length
      // refusal should trigger an automatic /compact and another paid turn.
      if (/^prompt (?:is )?too long\b/iu.test(failureHint ?? ""))
        return CLAUDE_CONTEXT_FULL_MESSAGE;
      return failureHint ?? "Claude stopped: a limit blocked the request.";
    case "rapid_refill_breaker":
      return "Claude stopped: the context refilled too quickly after compaction.";
    case "prompt_too_long":
      return CLAUDE_CONTEXT_FULL_MESSAGE;
    case "image_error":
      // Also says when pictures add up to more than one request may carry, and what helps.
      return failureHint ?? "Claude stopped: an image in the conversation could not be processed.";
    case "model_error":
      return "Claude stopped: the model returned an error.";
    default:
      return undefined;
  }
}

/** Why a turn that did not fail still ended early, when its last reply may not say so. */
function claudeEarlyEndNotice(reason: SDKResultMessage["terminal_reason"]): string | null {
  // The last two are newer than the SDK's own list.
  switch (reason as string | undefined) {
    case "hook_stopped":
      return "Your hook stopped Claude here.";
    case "conversation_ended":
      return "Claude ended this conversation. Start a new chat to continue.";
    case "five_hour_line_reached":
      return "Claude stopped here: your 5-hour limit reached the share you set for this chat.";
    default:
      return null;
  }
}

/**
 * What Auto mode refused without judging it, in Claude's words. Its safety check can be out for a
 * moment, or not pass through a gateway. Claude then finishes its answer without those actions,
 * yet the CLI flags the whole result as an error.
 */
function claudeUncheckedActions(message: SDKResultMessage): string | null {
  if (
    message.subtype !== "success" ||
    !message.is_error ||
    message.api_error_status != null ||
    terminalResultError(message.terminal_reason) !== undefined ||
    !message.permission_denials.some((denial) => Reflect.has(denial, "auto_mode_unchecked"))
  ) {
    return null;
  }
  return (
    resultUserFacingError(message)?.replace(/ \[auto_mode_unchecked\]$/, "") ??
    "Auto mode could not check some actions Claude tried, so they did not run."
  );
}

function isOverloadedResult(result: SDKResultMessage): boolean {
  return result.subtype === "success" && result.api_error_status === 529;
}

function terminalStatusFromResult(
  message: SDKResultMessage,
  failureHint?: string,
): Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
> {
  // The CLI can label an abort as success with is_error=false. Its explicit
  // terminal reason takes precedence over that envelope.
  if (
    message.terminal_reason === "aborted_tools" ||
    message.terminal_reason === "aborted_streaming"
  ) {
    return "interrupted";
  }
  // The SDK can report API failures as subtype "success" without a terminal
  // reason or a preceding error frame. Only explicit aborts override is_error.
  if (message.is_error && claudeUncheckedActions(message) === null) return "failed";
  if (message.subtype === "success") {
    return isOverloadedResult(message) ||
      message.api_error_status === 429 ||
      terminalResultError(message.terminal_reason, failureHint) !== undefined
      ? "failed"
      : "completed";
  }
  const errorText = message.errors.join("\n").toLowerCase();
  if (errorText.includes("interrupt")) {
    return "interrupted";
  }
  if (errorText.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function isClaudeActiveSteeringAbortResult(message: SDKResultMessage): boolean {
  return (
    message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools"
  );
}

/** What opening a thread's native process needs; a turn passes its own input. */
type ClaudeQueryOpenInput = Pick<
  ProviderAdapter.ProviderAdapterV2TurnInput,
  "appThread" | "threadId" | "providerThread" | "modelSelection" | "runtimePolicy"
> &
  Partial<
    Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput,
      "message" | "nativeThreadHasTurns" | "providerTurnOrdinal"
    >
  > & {
    /** Opened for keep-warm with no turn: keep-warm keeps its entry, the thread stays idle. */
    readonly idle?: true;
  };

function isClaudeProviderContinuationTurn(
  input: Pick<ProviderAdapter.ProviderAdapterV2TurnInput, "message">,
): boolean {
  return isProviderStartedTurn(input.message);
}

// Root turn output whose owner (the offered prompt or a queued wake turn)
// the prompt echo decides. Subagent frames, lifecycle frames, and anything
// else not produced by the root model turn pass straight through.
function isClaudePromptEchoGatedFrame(message: SDKMessage): boolean {
  switch (message.type) {
    case "assistant":
    case "stream_event":
    case "user":
      return message.parent_tool_use_id === null;
    case "result":
      return true;
    default:
      return false;
  }
}

type ClaudeSubagentStart = Extract<SDKMessage, { subtype: "task_started" }>;

function isClaudeSubagentStart(message: SDKMessage): message is ClaudeSubagentStart {
  return (
    message.type === "system" &&
    message.subtype === "task_started" &&
    !isClaudeNonSubagentTask(message)
  );
}

/** The calls whose results this frame brings. */
function claudeReturnedToolUseIds(message: SDKMessage): ReadonlyArray<string> {
  return [
    ...claudeToolResultBlocksFromAssistantMessage(message),
    ...claudeToolResultBlocksFromUserMessage(message),
  ].map((block) => block.tool_use_id);
}

// The tool_use a non-root frame belongs to: a subagent frame's parent, or a
// task lifecycle frame's tool_use_id.
function claudeFrameToolUseIds(message: SDKMessage): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const parent = Reflect.get(message, "parent_tool_use_id");
  if (typeof parent === "string") {
    ids.push(parent);
  }
  if (message.type === "system") {
    const toolUseId = Reflect.get(message, "tool_use_id");
    if (typeof toolUseId === "string") {
      ids.push(toolUseId);
    }
  }
  return ids;
}

function claudeEchoedPromptUuids(message: SDKMessage): ReadonlyArray<string> {
  const uuids = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(uuids)) {
    return uuids.filter((uuid): uuid is string => typeof uuid === "string");
  }
  const uuid = Reflect.get(message, "user_message_uuid");
  return typeof uuid === "string" ? [uuid] : [];
}

// The prompt a command_lifecycle frame (queued, started, completed)
// acknowledges. A CLI that sends them also echoes that uuid on the result of
// the turn answering the prompt; one that does not keeps the old path.
function claudePromptLifecycle(
  message: SDKMessage,
): { readonly uuid: string; readonly state: string } | null {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
}

// A result that answers a turn other than the pending prompt's. An echo
// names the prompts its turn consumed. Without one, only a process known to
// echo proves the turn foreign by its non-human origin; on a CLI that never
// echoes, that result can be the prompt turn's only result.
function isClaudeResultForOtherTurn(input: {
  readonly message: SDKResultMessage;
  readonly promptUuid: string;
  readonly steerUuids: ReadonlySet<string>;
  readonly promptEchoMode: ClaudeLiveQueryContext["promptEchoMode"];
}): boolean {
  const echoed = claudeEchoedPromptUuids(input.message);
  if (echoed.length > 0)
    return !echoed.some((uuid) => uuid === input.promptUuid || input.steerUuids.has(uuid));
  return (
    input.promptEchoMode !== "unknown" &&
    input.message.origin !== undefined &&
    input.message.origin.kind !== "human"
  );
}

function isClaudeTaskNotificationOriginResult(message: SDKMessage): message is SDKResultMessage & {
  readonly origin: Extract<
    NonNullable<SDKResultMessage["origin"]>,
    { readonly kind: "task-notification" }
  >;
} {
  return message.type === "result" && message.origin?.kind === "task-notification";
}

/** A zero count alone can also mean an immediate failure, or a result with its own reply. */
function isEmptyHandbackWake(
  context: ActiveClaudeTurnContext,
  result: SDKResultMessage | undefined,
) {
  return (
    context.followsHandback &&
    context.itemOrdinals.size === 0 &&
    !context.hasRootAssistantMessage &&
    !context.acceptedSteer &&
    result !== undefined &&
    isClaudeTaskNotificationOriginResult(result) &&
    result.origin.subkind === undefined &&
    result.num_turns === 0 &&
    result.subtype === "success" &&
    result.is_error === false &&
    !result.result?.trim()
  );
}

function unavailableClaudeLogin(status?: number | null) {
  return makeProviderFailure({
    class: "provider_error",
    code: status == null ? "claude_login_unavailable" : `api_error_${status}`,
    message: "Claude couldn't check your login. Send the message again in a moment.",
    retryable: false,
  });
}

/**
 * A CLI starting during a renewal can report authentication_failed without
 * ever receiving a rejection. Only check that first request, before any work.
 * A prompt has already gone to Claude, so never automatically send it again.
 */
const transientClaudeLoginFailure = Effect.fnUntraced(function* (
  context: ActiveClaudeTurnContext,
  message: SDKResultMessage,
  options: ClaudeAdapterV2Options,
) {
  if (
    message.subtype !== "success" ||
    (!message.is_error && message.terminal_reason !== "api_error")
  )
    return;
  const status = message.api_error_status;
  if (
    status === 408 ||
    (status != null && status >= 500 && status <= 599) ||
    (status == null && isProviderConnectionFailure(message.result, null))
  ) {
    return unavailableClaudeLogin(status);
  }
  if (
    status == null &&
    context.checkStartupLogin !== undefined &&
    !context.hasRootAssistantMessage &&
    !context.acceptedSteer &&
    message.num_turns <= 1 &&
    /^(?:API Error|Failed to authenticate: OAuth session expired and could not be refreshed)[.!]?$/iu.test(
      message.result.trim(),
    )
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const response = yield* context.checkStartupLogin;
    if (response === "unreachable") return unavailableClaudeLogin();
    if (!response) return;
    // This failed request may never emit a rate_limit_event of its own.
    const { limits, names } = claudeUsageResponseToLimits({ response, checkedAt });
    if (limits.windows.length > 0 && options.onUsageLimits) {
      if (options.scopedLimitNames) yield* Ref.set(options.scopedLimitNames, names);
      yield* options.onUsageLimits(limits);
    }
    return makeProviderFailure({
      class: "provider_error",
      code: "claude_login_recovered",
      message: "Claude verified your login after the request failed. Send your message again.",
      retryable: false,
    });
  }
});

// A gateway passes on the API's own wording, with a retry delay that credits do not depend on.
const CLAUDE_CREDITS_REQUIRED_ERROR =
  /^(?:API Error:\s*)?(?:Usage credits required for 1M context|(?:Request rejected \(429\) · )?Usage credits are required for long context requests)\b/i;

function isClaudeNonResettingRateLimit(info: {
  readonly rateLimitType?: unknown;
  readonly overageDisabledReason?: unknown;
  readonly errorCode?: unknown;
  readonly resetsAt?: unknown;
}): boolean {
  return (
    // With a reset time it is a plan's window that may also be bought past, and it does end.
    (info.errorCode === "credits_required" && info.resetsAt === undefined) ||
    (info.rateLimitType === "overage" &&
      typeof info.overageDisabledReason === "string" &&
      /^(?:overage_not_provisioned|no_limits_configured|.*(?:_disabled|_zero_credit_limit))$/.test(
        info.overageDisabledReason,
      ))
  );
}

function isClaudeCreditsRequiredResult(message: SDKResultMessage): boolean {
  return message.subtype === "success"
    ? message.is_error &&
        // The SDK does not declare this tag for a model that only runs on usage credits.
        (("api_error" in message && message.api_error === "model_requires_usage_credits") ||
          CLAUDE_CREDITS_REQUIRED_ERROR.test(message.result.trim()))
    : message.errors.some((error) => CLAUDE_CREDITS_REQUIRED_ERROR.test(error.trim()));
}

function providerFailureFromResult(
  message: SDKResultMessage,
  completedAt: DateTime.Utc,
  failureHint?: string,
  usageLimited = false,
  /** Claude said the login failed (`authentication_failed`), which the result may not show. */
  signedOut = false,
): OrchestrationV2ProviderFailure | null {
  if (claudeUncheckedActions(message) !== null) return null;
  // shortcut: accept 9router's wrapped 429 cooldown; prefer native reset metadata when available.
  // CLIProxyAPI may include another provider's cooldown inside its last error.
  const directGatewayLimit =
    message.subtype === "success" && message.is_error && message.api_error_status === 429
      ? (/^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
          message.result,
        ) ??
        /^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down \(last error: [\s\S]*\) \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/.exec(
          message.result,
        ))
      : null;
  const gatewayLimit =
    failureHint === undefined &&
    message.subtype === "success" &&
    message.is_error &&
    message.terminal_reason === "api_error" &&
    message.api_error_status === 503
      ? /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
          message.result,
        )
      : null;
  const cooldown = directGatewayLimit ?? gatewayLimit;
  if (cooldown) {
    const seconds =
      Number(cooldown[1] ?? 0) * 3_600 + Number(cooldown[2] ?? 0) * 60 + Number(cooldown[3] ?? 0);
    const resetMs = DateTime.toEpochMillis(completedAt) + seconds * 1_000;
    if (seconds > 0 && resetMs < 8.64e15) {
      return makeProviderFailure({
        class: "usage_limit",
        message: "Claude API rate limit reached. Try again later.",
        code: "api_error_429",
        retryable: true,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(resetMs)),
      });
    }
  }
  const creditsRequired = isClaudeCreditsRequiredResult(message);
  const failureClass =
    !creditsRequired &&
    ((message.subtype === "success" && message.api_error_status === 429) || usageLimited)
      ? "usage_limit"
      : signedOut
        ? "authentication_error"
        : "provider_error";
  const listedError = resultUserFacingError(message);
  const structuredError = isOverloadedResult(message)
    ? "Claude API is overloaded (529). Try again shortly."
    : !creditsRequired && message.subtype === "success" && message.api_error_status === 429
      ? "Claude API rate limit reached. Try again later."
      : terminalResultError(
          message.terminal_reason,
          failureHint ??
            (message.subtype === "success" &&
            (message.is_error || message.result.trimStart().startsWith("API Error"))
              ? apiErrorResultReason(message.result)
              : undefined),
          usageLimited,
        );
  const finalizeCreditsFailure = (
    failure: OrchestrationV2ProviderFailure,
  ): OrchestrationV2ProviderFailure => {
    if (!creditsRequired || failure.class !== "usage_limit") return failure;
    const { resetAt: _resetAt, ...rest } = failure;
    return { ...rest, class: "provider_error", retryable: false, summary: failure.message };
  };
  if (message.subtype !== "success") {
    return finalizeCreditsFailure(
      makeProviderFailure({
        message: listedError ?? structuredError ?? message.errors.join("\n"),
        code: message.subtype,
        class: failureClass,
        ...(creditsRequired ? { retryable: false } : {}),
      }),
    );
  }
  if (!message.is_error && structuredError === undefined) {
    return null;
  }
  const apiErrorStatus = message.api_error_status ?? null;
  const failure = makeProviderFailure({
    message: listedError ?? structuredError ?? failureHint ?? message.result,
    code:
      apiErrorStatus === null
        ? (message.terminal_reason ?? "sdk_result_error")
        : `api_error_${apiErrorStatus}`,
    class: failureClass,
    retryable: creditsRequired
      ? false
      : apiErrorStatus === 404 || apiErrorStatus === 501
        ? false
        : apiErrorStatus !== null && apiErrorStatus >= 500 && apiErrorStatus <= 599
          ? true
          : null,
  });
  // The CLI can prefix a 403 with "Failed to authenticate", which otherwise
  // overrides the HTTP status in the shared failure classifier.
  return apiErrorStatus === 403 && failure.class === "authentication_error"
    ? { ...failure, class: "permission_error", summary: "Claude denied access to this request." }
    : finalizeCreditsFailure(failure);
}

function providerFailureFromApiRetry(message: {
  readonly error: string;
  readonly error_status: number | null;
}): OrchestrationV2ProviderFailure {
  const errorName = message.error.replaceAll("_", " ");
  return makeProviderFailure({
    // No status and no known error: no answer came at all.
    message:
      message.error_status === null && message.error === "unknown"
        ? "Claude can't reach the API."
        : `Claude API ${errorName}.`,
    code:
      message.error_status === null
        ? message.error
        : `api_error_${Math.trunc(message.error_status)}`,
    class:
      message.error_status === 429
        ? "usage_limit"
        : message.error_status === null
          ? "transport_error"
          : "provider_error",
    retryable: true,
  });
}

function buildAssistantArtifacts(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeItemId: string;
  readonly text: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
}): {
  readonly node: OrchestrationV2ExecutionNode;
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
} {
  const nodeId = input.idAllocator.derive.nodeFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const messageId = input.idAllocator.derive.messageFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const turnItemId = input.idAllocator.derive.turnItemFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const nativeItemRef = {
    driver: CLAUDE_PROVIDER,
    nativeId: input.nativeItemId,
    strength: "strong" as const,
  };
  const text = withoutClaudeMemoryMarks(input.text);

  return {
    node: {
      id: nodeId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      parentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      kind: "assistant_message",
      status: "completed",
      countsForRun: false,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
    },
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: input.completedAt,
      updatedAt: input.completedAt,
    },
    turnItem: {
      id: turnItemId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: null,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      updatedAt: input.completedAt,
      type: "assistant_message",
      messageId,
      text,
      streaming: false,
    },
  };
}

const CLAUDE_USAGE_LIMIT_WINDOWS = {
  five_hour: "5-hour",
  seven_day: "7-day",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model",
  overage: "overage",
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string>;

/** Beyond this the reset time is not credible, so the row ships without a wait. */
const CLAUDE_USAGE_LIMIT_MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

/** Claude Code 2.1.348+ reports an unattended usage wait. The next check
 * can be earlier than the reset and at most six hours away. */
function claudeRetryWait(
  message: Extract<SDKMessage, { subtype: "api_retry" }>,
  now: DateTime.Utc,
) {
  const limit = field(message, "usage_limit");
  const seconds = field(limit, "resets_at");
  if (
    typeof seconds !== "number" ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(message.retry_delay_ms)
  )
    return;
  const resetMs = seconds * 1000;
  const remaining = resetMs - DateTime.toEpochMillis(now);
  if (remaining <= 0 || remaining > CLAUDE_USAGE_LIMIT_MAX_WAIT_MS) return;
  const type = text(field(limit, "rate_limit_type"));
  const failure = makeProviderFailure({
    class: "usage_limit",
    code: "api_error_429",
    message: "Claude usage limit reached.",
    resetAt: DateTime.formatIso(DateTime.makeUnsafe(resetMs)),
  });
  return {
    waitMs: Math.min(remaining, 6 * 60 * 60_000, Math.max(0, message.retry_delay_ms)),
    failure:
      type && isClaudeModelLimitRejection(new Set([type]), [])
        ? { ...failure, usageLimitScope: "model" as const }
        : failure,
  };
}

/**
 * `resetsAt` is epoch seconds. The row states the remaining wait rather than a
 * wall-clock time: this renders on the server, while the row is read on clients
 * that may sit in another timezone and locale, and that carry their own
 * timestamp preference. A wait reads the same everywhere.
 */
function describeClaudeUsageLimit(
  info: SDKRateLimitInfo,
  nowMs: number,
  names: ClaudeScopedLimitNames,
): string {
  const label =
    info.rateLimitType === "seven_day_overage_included" && names.overageIncluded
      ? `7-day ${names.overageIncluded}`
      : info.rateLimitType
        ? CLAUDE_USAGE_LIMIT_WINDOWS[info.rateLimitType]
        : undefined;
  const resetsAtMs = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
  const waitMs =
    resetsAtMs === undefined || !Number.isFinite(nowMs) ? undefined : resetsAtMs - nowMs;
  const wait =
    waitMs !== undefined && waitMs > 0 && waitMs <= CLAUDE_USAGE_LIMIT_MAX_WAIT_MS
      ? formatClaudeUsageLimitWait(waitMs)
      : undefined;
  return `Claude usage limit reached. This turn is paused until the ${
    label ? `${label} ` : ""
  }limit resets${wait ? ` in ${wait}` : ""}.`;
}

function formatClaudeUsageLimitWait(waitMs: number): string {
  const totalMinutes = Math.ceil(waitMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
  }
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

interface ActiveClaudeTurnContext {
  // Done once this turn may no longer start a background compaction: the turn ended, Claude
  // compacted natively, or the session keeps Claude's own precompute.
  readonly compactionPrepareClosed: Deferred.Deferred<void>;
  // Set when the retry budget or an unanswered request stops the turn, which then fails with it.
  stalledFailure?: OrchestrationV2ProviderFailure;
  // Set when the prompt starts or a request goes out; cleared by the turn's next frame.
  unansweredRequestSince?: DateTime.Utc | undefined;
  unansweredRequestFiber?: Fiber.Fiber<void, unknown> | undefined;
  input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  nativeMessageCursor: string | null;
  hasRootAssistantMessage: boolean;
  /** A report delivered separately can leave one empty task notification after the reply. */
  receivedHandback?: true;
  followsHandback?: true;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerTurnOrdinal: number;
  readonly startedAt: DateTime.Utc;
  // Output speed of this turn's root replies (see ClaudeGeneration.ts).
  readonly generation: ClaudeGeneration;
  // A compaction Claude announced (`status: "compacting"`) and has not ended.
  // Its row shows while it runs; the boundary completes that same row.
  compaction: { readonly nativeItemId: string; readonly startedAt: DateTime.Utc } | null;
  // Item ordinals allocated in this turn. Later turns never look items up
  // here: a subagent resumed from another turn keeps its ordinal on the
  // session subagent registry.
  readonly itemOrdinals: Map<string, number>;
  readonly planIds: Map<string, OrchestrationV2PlanArtifact["id"]>;
  readonly assistant: {
    // Assistant ids stay deduplicated across native replies. A result-only fallback
    // belongs to its own reply even if another reply included an assistant item.
    fallbackText: string;
    fallbackNativeItemId: string;
    /** The last line of Claude Code's own that this turn showed. */
    statusLine?: string | undefined;
    emittedNativeItemIds: Set<string>;
    lastReply: ReturnType<typeof buildAssistantArtifacts> | undefined;
    // A fallback notice can retract a block by SDK uuid after its replacement has arrived.
    readonly replies: Map<string, ReturnType<typeof buildAssistantArtifacts>>;
    retractedSinceLastReply: boolean;
    // The text block Claude is writing. The finished block completes the same item.
    writing: {
      readonly messageId: string;
      readonly blockIndex: number;
      readonly itemId: string;
      readonly ordinal: number;
      readonly startedAt: DateTime.Utc;
    } | null;
  };
  readonly reasoning: {
    messageId: string | null;
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly snapshots: Set<string>;
    // The latest snapshot block, when it was thinking. Its text is empty when
    // Claude's default display omits the reasoning.
    lastThinking: {
      readonly messageId: string;
      readonly itemId: string;
      readonly text: string;
      readonly followsThinking: boolean;
    } | null;
    readonly blocks: Map<
      string,
      { readonly startedAt: DateTime.Utc; readonly ordinal: number; text: string }
    >;
  };
  // One root request. A compaction invalidates its usage but retains its id so
  // a final pre-compaction snapshot cannot restore the larger context.
  streamUsage: {
    readonly messageId: string;
    readonly model: string;
    usage: ClaudeMessageUsage | null;
  } | null;
  pendingCommandWake?: boolean;
  // A background subagent reported and no request has carried that yet. Claude wakes up for it.
  owesSubagentWake?: boolean;
  measuredContext?: OrchestrationV2ProviderTurn["tokenUsage"];
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly ignoredTaskIds: Set<string>;
  readonly announcedUsageLimits: Set<string>;
  checkStartupLogin?: ClaudeAgentSdkQuerySession["checkLogin"];
  latestAssistantError: SDKAssistantMessage["error"];
  readonly rejectedRateLimitTypes: Set<string>;
  readonly rateLimitResetTimes: Map<string, string | null>;
  readonly rateLimitWindowIds: Map<string, ReadonlyArray<string>>;
  // Claude can acknowledge the offer while keeping a steer behind a foreground tool.
  readonly pendingSteers: Map<
    string,
    {
      readonly messageId: MessageId;
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
    }
  >;
  /** A root answer can precede Claude's next step reading a queued steer. */
  heldResult?: SDKResultMessage;

  readonly steerUuids: Set<string>;
  // Usage of the results that steers ended, oldest first. The final result's
  // usage covers only its own segment, so the turn bills these as well.
  acceptedSteer: boolean;
  readonly steeredSegmentUsage: Array<SDKResultMessage["usage"]>;
  readonly subagentsByTaskId: Map<string, ActiveClaudeSubagent>;
  readonly subagentsByToolUseId: Map<string, ActiveClaudeSubagent>;
  readonly subagentNodesByTaskId: Map<string, OrchestrationV2ExecutionNode["id"]>;
  // Set on turns that offered a prompt. Claude runs a wake turn it queued
  // for background work before the next prompt's turn, and only the
  // prompt's turn echoes this uuid (see handleSdkMessage).
  readonly promptUuid: string | null;
  promptQueued: boolean;
  promptEcho: "pending" | "confirmed";
  // Claude acknowledged starting the prompt (command_lifecycle "started").
  promptStarted: boolean;
  // Root frames seen before the echo; held only when the CLI echoes early.
  gatedFramesBeforeEcho: number;
  readonly heldRootFrames: Array<SDKMessage>;
}

// When each SDK frame reached the adapter; a streamed frame is only here while something holds it.
// Reply timing reads it, since a frame held for a prompt echo or a wake is handled after it arrived.
const claudeFrameArrivals = new WeakMap<SDKMessage, DateTime.Utc>();

/** The turn's output speed, once a root reply has been timed. */
function claudeGenerationField(context: Pick<ActiveClaudeTurnContext, "generation">) {
  const generation = generationSnapshot(context.generation.meter);
  return generation === undefined ? {} : { generation };
}

interface ActiveClaudeProviderRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly lastAttemptAt: DateTime.Utc;
  readonly expiryWatch: Fiber.Fiber<unknown>;
  readonly itemOrdinal: number;
}

/** A subagent whose model did not answer, while Claude asks it again by itself. */
interface ActiveClaudeSubagentRetry {
  readonly taskId: string;
  readonly threadId: ThreadId;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly nativeItemId: string;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  /** What the subagent's card said before. */
  readonly progress: string | undefined;
}

interface ActiveClaudeSubagent {
  task: OrchestrationV2Subagent;
  // Local parent-turn cleanup can end the card without a native task outcome.
  readonly confirmedOutcome: ProviderAdapter.ProviderAdapterV2SubagentOutcome | undefined;
  // The launch run's root node. task.parentNodeId is that same node, or the
  // owning subagent's node for a subagent another subagent started.
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  /**
   * The child thread object itself, not just its id: workflow members are
   * parented to it long after the launching turn has settled, and building a
   * child thread needs the whole parent.
   */
  childThread: OrchestrationV2AppThread | null;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  // The tool call that started the current run: the Agent launch, then each
  // SendMessage that resumes the subagent. A new one means a new prompt.
  readonly runToolUseId: string | null;
  // The lead's launching Agent call is still open, so the lead waits on this child. An
  // async-launch ack, or a resume (whose call only acknowledges delivery), leaves it in the
  // background. Presentation only.
  readonly foreground: boolean;
  // The API effort the subagent runs at: its Agent call's, else its owner's,
  // else the session's. Undefined when none is sent and the model default applies.
  readonly effort: string | undefined;
  nextChildItemOrdinal: number;
  resultItemOrdinal: number | null;
  // The row of the newest result, kept when the subagent starts another run.
  resultNativeItemId: string | null;
  // The subagent's latest assistant message routed into its child thread,
  // accumulated across the per-content-block snapshots that share one native
  // message id. A completion result equal to it is already on screen.
  lastAssistantText: string | null;
  lastAssistantMessageId: string | null;
}

interface ClaudeLiveQueryContext {
  // What the process was opened with; a background compaction runs its copy the same way.
  readonly options: ClaudeAgentSdkQueryOptions;
  contextLimits?: ClaudeContextLimits | undefined;
  /** The newest question for them; the answer to an older one is dropped. */
  contextLimitsAsked?: object | undefined;
  overviewStatus?: string;
  // Compaction during offer must not acknowledge a snapshot from the old context.
  overviewContextVersion?: number;
  readonly nativeThreadId: string;
  readonly query: ClaudeAgentSdkQuerySession;
  readonly queryPolicyKey: string;
  /** Leaves out what may wait for background work to end: the user's MCP servers and skills. */
  readonly backgroundWorkPolicyKey: string;
  // claudeInstructionSettingsKey at launch.
  readonly instructionsKey: string;
  // The selection this process runs now. Live changes update it.
  selection: CompiledClaudeModelSelection;
  // The program file and model this process started with. An update installs
  // another program file.
  readonly program: string | undefined;
  readonly startedWithApiModelId: string;
  readonly closed: Deferred.Deferred<void, never>;
  /** Epoch ms. */
  readonly openedAt: number;
  // Retained for process-exit cleanup even when its last turn failed.
  lastTurn: ActiveClaudeTurnContext | null;
  /** Resumed, it closed tasks its last run left open. See `closesOldTasks`. */
  closedOldTasks?: true;
  /** Why the program ended, for a turn that was still attaching to it. */
  endedWith?: unknown;
  // Whether this CLI process echoes a prompt's uuid on the first frame of
  // the turn answering it ("early") or only on its result. Learned from the
  // first prompt turn. "acknowledged": the CLI confirmed it took a prompt's
  // uuid before any echo, so it echoes, but a resume's own turns can still
  // run ahead of that prompt.
  promptEchoMode: "unknown" | "acknowledged" | "early" | "result_only";
  // The mode this process was opened in, and the mode the CLI last reported
  // (init and status frames). Claude changes the latter itself through
  // EnterPlanMode.
  readonly openedPermissionMode: PermissionMode;
  permissionMode: PermissionMode;
  readonly sessionCronStarts: () => ReadonlyMap<string, number>;
  readonly timers: ReturnType<ProviderAdapter.ProviderSessionTimers["open"]> | undefined;
  /** The long prompts this process was told to send itself later. */
  readonly timerPrompts: Set<string>;
  // Stop, rollback or fork is closing this process; its work is ending.
  stopping: boolean;
  // Registry entries still running when this process opened. Their process
  // is gone and never reports their end; any later task_started replaces the
  // entry, so an entry still in this set runs nowhere.
  readonly subagentsFromEarlierProcesses: ReadonlySet<ActiveClaudeSubagent>;
  // Set once this process runs a skill with hooks of its own; they last until it exits.
  hasSkillHooks: boolean;
}

/** Claude runs `/name` only when it starts the message's last text block. */
function claudeCommandName(message: SDKUserMessage): string | undefined {
  const { content } = message.message;
  const last = typeof content === "string" ? content : content.at(-1);
  const text = typeof last === "string" ? last : last?.type === "text" ? last.text : "";
  return /^\/(\S+)/u.exec(text)?.[1];
}

interface ActiveClaudeToolCall {
  readonly itemKey: string;
  readonly nativeItemId: string;
  /** As its frame or permission request named it. */
  readonly parentToolUseId: string | null;
  readonly toolName: string;
  readonly classification: ClaudeToolClassification;
  readonly input: ClaudeNativeToolInput;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly presentation?: ClaudeToolPresentation;
}

// What is known about a subagent before its task_started registers it,
// keyed by the tool_use_id that launches it.
interface PendingClaudeSubagentLaunch {
  // The Agent call's turn, which can settle before its task_started arrives.
  readonly context?: ActiveClaudeTurnContext;
  // Names the call when it fails before a subagent exists.
  readonly input?: ClaudeNativeToolInput;
  readonly model?: string;
  readonly effort?: string;
  // The Agent call's subagent_type ("Explore", "general-purpose", a custom agent).
  readonly nativeType?: string;
  // parent_tool_use_id of the subagent whose own Agent call launches this one.
  readonly ownerToolUseId?: string;
}

/**
 * Agent calls name aliases ("opus") and replies name dated ids; both resolve
 * to the catalog slug. A subagent's thread then keeps one model name across
 * its launch, its replies and a resume after a restart, so a later report of
 * the same model never reads as a model change that drops its effort. The
 * catalog is the instance's, so a custom model keeps its own name.
 */
function canonicalClaudeSubagentModel(catalog: ClaudeModelCatalog, model: string): string {
  return resolveClaudeModelSlug(catalog, model);
}

/**
 * The selection a subagent's thread shows. An effort its model does not offer
 * is not sent for it, so it is left out (a nested subagent still inherits it).
 */
function claudeSubagentModelSelection(
  catalog: ClaudeModelCatalog,
  instanceId: ModelSelection["instanceId"],
  model: string,
  effort: string | undefined,
): ModelSelection {
  const descriptor = getClaudeCatalogModelCapabilities(catalog, model).optionDescriptors?.find(
    (candidate) => candidate.id === "effort",
  );
  const offered =
    effort !== undefined &&
    descriptor?.type === "select" &&
    descriptor.options.some((option) => option.id === effort);
  return { instanceId, model, ...(offered ? { options: [{ id: "effort", value: effort }] } : {}) };
}

const PENDING_CLAUDE_SUBAGENT_CAP = 64;
// Per-subagent bound on frames held while waiting for task_started.
const PENDING_CLAUDE_SUBAGENT_FRAME_CAP = 256;

function rememberPendingClaudeSubagentLaunch(
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  launch: PendingClaudeSubagentLaunch,
): void {
  pending.set(toolUseId, { ...pending.get(toolUseId), ...launch });
  if (pending.size <= PENDING_CLAUDE_SUBAGENT_CAP) {
    return;
  }
  const oldest = pending.keys().next();
  if (!oldest.done) {
    pending.delete(oldest.value);
  }
}

/**
 * Agent calls carry model and effort overrides even when the SDK omits child
 * assistant snapshots. A subagent's own Agent call arrives only in its
 * snapshot, so the owner recorded here is all that links the subagent it
 * starts back to it.
 */
function rememberClaudeSubagentLaunch(
  catalog: ClaudeModelCatalog,
  context: ActiveClaudeTurnContext,
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  input: ClaudeNativeToolInput,
  ownerToolUseId: string | null,
): void {
  if (context.subagentsByToolUseId.has(toolUseId)) return;
  const requested = firstStringInputField(input, ["model"]);
  // "inherit" is the caller's model: the session's here, an owner's once
  // task_started resolves it.
  const model =
    requested !== "inherit"
      ? requested && canonicalClaudeSubagentModel(catalog, requested)
      : ownerToolUseId === null
        ? context.input.modelSelection.model
        : undefined;
  const effort = firstStringInputField(input, ["effort"]);
  const nativeType = firstStringInputField(input, ["subagent_type"])?.trim();
  // A model already known (a snapshot's, or an earlier sighting of this
  // call) wins over the requested one.
  const launch: PendingClaudeSubagentLaunch = {
    context: pending.get(toolUseId)?.context ?? context,
    input,
    ...(model === undefined || pending.get(toolUseId)?.model !== undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(nativeType ? { nativeType } : {}),
    ...(ownerToolUseId === null ? {} : { ownerToolUseId }),
  };
  rememberPendingClaudeSubagentLaunch(pending, toolUseId, launch);
}

type PendingClaudeRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestId: OrchestrationV2RuntimeRequest["id"];
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ProviderApprovalDecision, never>;
    }
  | {
      readonly type: "user_input";
      readonly requestId: OrchestrationV2RuntimeRequest["id"];
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    };

export function claudeUserInputQuestions(
  input: unknown,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const questions =
    typeof value === "object" && value !== null ? Reflect.get(value, "questions") : undefined;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((value: unknown, index: number) => {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (question.length === 0) return [];
    const header =
      typeof record.header === "string" && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`;
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (typeof option !== "object" || option === null) return [];
          const optionRecord = option as Record<string, unknown>;
          const label = typeof optionRecord.label === "string" ? optionRecord.label.trim() : "";
          if (label.length === 0) return [];
          const description =
            typeof optionRecord.description === "string" ? optionRecord.description.trim() : "";
          return [{ label, description: description || label }];
        })
      : [];
    return [
      {
        id: question,
        header,
        question,
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

/** Claude finds an answer by the exact text it asked; the app knows a question by its trimmed text. */
export function claudeSdkUserInputAnswers(
  answers: ProviderUserInputAnswers,
  questions?: unknown,
): NonNullable<AskUserQuestionInput["answers"]> {
  const askedAs = new Map(
    (Array.isArray(questions) ? questions : []).flatMap((entry: unknown) => {
      const question = field(entry, "question");
      return typeof question === "string" ? [[question.trim(), question] as const] : [];
    }),
  );
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      askedAs.get(question) ?? question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ")
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

export function claudeTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const todos =
    typeof value === "object" && value !== null ? Reflect.get(value, "todos") : undefined;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo, index) => {
    if (typeof todo !== "object" || todo === null) return [];
    const text =
      typeof Reflect.get(todo, "content") === "string"
        ? String(Reflect.get(todo, "content")).trim()
        : "";
    if (text.length === 0) return [];
    const nativeStatus = Reflect.get(todo, "status");
    return [
      {
        id: `todo-${index}`,
        text,
        status:
          nativeStatus === "completed"
            ? "completed"
            : nativeStatus === "in_progress"
              ? "running"
              : "pending",
      },
    ];
  });
}

/** One Claude session's task list, keyed by Claude's task id, in creation order. */
type ClaudeTaskList = ReadonlyMap<string, Omit<OrchestrationV2PlanStep, "id">>;

function claudeTaskField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function claudeTaskString(value: unknown, key: string): string | undefined {
  const field = claudeTaskField(value, key);
  return typeof field === "string" && field.trim().length > 0 ? field.trim() : undefined;
}

function claudeTaskStatus(value: unknown): OrchestrationV2PlanStep["status"] | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

/**
 * Applies a finished TaskCreate, TaskUpdate or TaskList call to a task list.
 * Claude 5 tracks todos with these tools instead of TodoWrite. Ids come from
 * Claude (TaskCreate reports them in its result), a `deleted` status removes
 * the task, and TaskList replaces the whole list. Returns undefined when the
 * call is not a task tool or leaves the list unchanged.
 */
function applyClaudeTaskTool(
  tasks: ClaudeTaskList,
  toolName: string,
  input: unknown,
  result: unknown,
): ClaudeTaskList | undefined {
  if (toolName === "TaskList") {
    const listed = claudeTaskField(result, "tasks");
    if (!Array.isArray(listed)) return undefined;
    const next = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    for (const task of listed) {
      const id = claudeTaskString(task, "id");
      const text = claudeTaskString(task, "subject");
      const status = claudeTaskStatus(claudeTaskField(task, "status"));
      if (id !== undefined && text !== undefined && status !== undefined) {
        next.set(id, { text, status });
      }
    }
    return next.size === 0 && tasks.size === 0 ? undefined : next;
  }
  if (toolName === "TaskCreate") {
    const created = claudeTaskField(result, "task");
    const id = claudeTaskString(created, "id");
    const text = claudeTaskString(created, "subject") ?? claudeTaskString(input, "subject");
    if (id === undefined || text === undefined) return undefined;
    return new Map(tasks).set(id, { text, status: "pending" });
  }
  if (toolName !== "TaskUpdate" || claudeTaskField(result, "success") === false) {
    return undefined;
  }
  const id = claudeTaskString(input, "taskId") ?? claudeTaskString(result, "taskId");
  const task = id === undefined ? undefined : tasks.get(id);
  if (id === undefined || task === undefined) return undefined;
  const nativeStatus = claudeTaskField(input, "status");
  if (nativeStatus === "deleted") {
    const next = new Map(tasks);
    next.delete(id);
    return next;
  }
  const text = claudeTaskString(input, "subject") ?? task.text;
  const status = claudeTaskStatus(nativeStatus) ?? task.status;
  if (text === task.text && status === task.status) return undefined;
  return new Map(tasks).set(id, { text, status });
}

/** A SendMessage that Claude holds until the subagent's next tool round or the end of its run. */
function claudeMessageQueuedForAgent(toolName: string, input: unknown, result: unknown) {
  if (toolName !== "SendMessage" || claudeTaskField(result, "queuedForAgent") !== true) {
    return undefined;
  }
  const taskId =
    claudeTaskString(claudeTaskField(result, "pin"), "id") ?? claudeTaskString(input, "to");
  const message = claudeTaskString(input, "message");
  return taskId === undefined || message === undefined ? undefined : { taskId, message };
}

/** The list Claude keeps on disk for a session, one JSON file for each task. */
function claudeStoredTaskList(files: ReadonlyArray<string>): ClaudeTaskList {
  const stored = files.flatMap((file): Array<unknown> => {
    try {
      return [JSON.parse(file)];
    } catch {
      return [];
    }
  });
  // Claude's own bookkeeping, which TaskList leaves out too.
  const tasks = stored.filter(
    (task) => claudeTaskField(claudeTaskField(task, "metadata"), "_internal") === undefined,
  );
  tasks.sort(
    (left, right) => Number(claudeTaskField(left, "id")) - Number(claudeTaskField(right, "id")),
  );
  return applyClaudeTaskTool(new Map(), "TaskList", undefined, { tasks }) ?? new Map();
}

function claudeTaskSteps(tasks: ClaudeTaskList): ReadonlyArray<OrchestrationV2PlanStep> {
  return [...tasks].map(([id, task]) => ({ id: `task-${id}`, ...task }));
}

// ExitPlanMode asks for the user's approval; a plan here is answered with a later message instead.
const CLAUDE_PLAN_CAPTURED =
  "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.";

export function claudeProposedPlan(input: unknown): string | null {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const plan = typeof value === "object" && value !== null ? Reflect.get(value, "plan") : undefined;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : null;
}

export interface ClaudeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly crypto: Crypto.Crypto;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /**
   * The credential each new Claude process starts with (ClaudeLogin.ts). The
   * base environment then leaves the fallback token out.
   */
  readonly launchEnvironment?: (environment: NodeJS.ProcessEnv) => Effect.Effect<NodeJS.ProcessEnv>;
  /** Whether the installed Claude can continue another account's chat. See `makeClaudeQueryOptions`. */
  readonly takesOverChats?: Effect.Effect<boolean>;
  /** Sink for wake-turn continuation requests; defaults to dropping them. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

export const makeClaudeAdapterV2 = Effect.fn("makeClaudeAdapterV2")(function* (
  adapterOptions: ClaudeAdapterV2Options,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const prepareChatEnvironment = yield* ProviderHost.chatEnvironment;
  const agentScope = yield* AgentScope;
  const { attachmentsDir, fileSystem, path, crypto, idAllocator, queryRunner } = adapterOptions;
  const reportedContextWindows = new Map<string, number>();
  // Keep the baseline across idle release. The compacted summary and its
  // replayed tail can already occupy a large part of the context window.
  const adoptedCompactions = new Map<string, { inputTokens?: number }>();
  const getModelContextWindow = (selection: ModelSelection) =>
    claudeContextWindow(selection) ??
    reportedContextWindows.get(compileClaudeModelSelection(selection).apiModelId);
  let warmBlockedReason: string | null = null;
  // An idle release can close the provider session before the user resends.
  const missingConversation = new Map<ThreadId, string>();
  const warmAccountLimits = new Map<string, string>();
  const warmSessions = new Set<ProviderAdapter.ProviderSessionKeepWarmHandle>();
  // Failed MCP servers a chat was told about. It outlives the session: Claude restarts after idling.
  const reportedProblems = new Set<string>();
  const stopWarmSessions = Effect.suspend(() =>
    Effect.forEach(warmSessions, (handle) => handle.stop, { discard: true }),
  );
  // Subagent model names and effort levels, including the instance's custom models.
  const subagentModelCatalog = scopeClaudeModelCatalog(
    BUNDLED_CLAUDE_MODEL_CATALOG,
    adapterOptions.settings.customModels,
  );
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };

  // Re-scan on every send: skills are added and switched off mid-session, and
  // the scan is a few directory reads. A skill switched off via skillOverrides,
  // or reserved for the agent with `user-invocable: false`, is left as prose:
  // the CLI would answer `/name` with a notice instead of running it.
  const takesOverChats = adapterOptions.takesOverChats ?? Effect.succeed(false);
  const launchEnvironment =
    adapterOptions.launchEnvironment?.(adapterOptions.environment) ??
    Effect.succeed(adapterOptions.environment);
  const historyConfigDir = (cwd: string | null) =>
    claudeHistoryConfigDir(adapterOptions.environment, cwd);
  const userInvocableSkillNames = (
    cwd: string | null,
    options: ClaudeAgentSdkQueryOptions,
    hookSkills?: Set<string>,
  ) =>
    discoverClaudeSkills(
      adapterOptions.settings,
      cwd ?? undefined,
      adapterOptions.environment,
      options.additionalDirectories,
    ).pipe(
      Effect.tap((skills) =>
        Effect.sync(() => {
          if (hookSkills === undefined) return;
          hookSkills.clear();
          for (const skill of skills) {
            if (skill.enabled && skill.addsSessionHooks) hookSkills.add(skill.name);
          }
        }),
      ),
      Effect.map(
        (skills) =>
          new Set(
            skills
              .filter((skill) => skill.enabled && skill.userInvocable !== false)
              .map((skill) => skill.name),
          ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    // Claude Code's `/btw`. A thread with a live CLI asks that process, so
    // the answer sees the turn in flight; otherwise a fork of the session is
    // opened for the side chat. A fork that never takes a turn writes nothing.
    // Each question re-reads the thread, so a chat opened while no CLI ran
    // moves to the live process, or to a fresh fork, once the thread moves on.
    openSideChat: Effect.fn("ClaudeAdapterV2.openSideChat")(function* (sideInput) {
      const history: Array<ProviderAdapter.ProviderAdapterV2SideQuestionExchange> = [];
      let forkedSession: ClaudeAgentSdkQuerySession | null = null;
      let forkedKey: string | undefined;
      const closeFork = Effect.fnUntraced(function* () {
        if (forkedSession === null) return;
        const session = forkedSession;
        forkedSession = null;
        yield* session.close.pipe(Effect.ignore);
      }, Effect.uninterruptible);
      yield* Effect.addFinalizer(() => closeFork());
      const openForkedSession = Effect.fnUntraced(function* (
        current: ProviderAdapter.ProviderAdapterV2SideChatCurrent,
      ) {
        const { providerThread } = current;
        const nativeThreadId = yield* getNativeThreadId(providerThread);
        const modelSelection = current.modelSelection ?? sideInput.modelSelection;
        const runtimePolicy = current.runtimePolicy ?? sideInput.runtimePolicy;
        const resumeSessionAt = yield* getNativeConversationHeadId(providerThread);
        // @effect-diagnostics-next-line preferSchemaOverJson:off -- compare serializable selection and policy values for fork reuse.
        const key = JSON.stringify([
          nativeThreadId,
          resumeSessionAt,
          providerThread.lastRunOrdinal,
          modelSelection,
          runtimePolicy,
        ]);
        if (forkedSession !== null && forkedKey === key) return forkedSession;
        yield* closeFork();
        // Built exactly as openQuery builds the thread's own process (tools,
        // MCP servers, system prompt, model, directories, permission mode),
        // so the side question's request shares the thread's cached prefix.
        const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(runtimePolicy);
        const mcpOverrides = claudeMcpQueryOverrides({
          mcpSession: yield* mcpSessions.read(sideInput.threadId),
          readOnlySandbox: sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly",
          ...(queryPolicy.allowedTools === undefined
            ? {}
            : { allowedTools: queryPolicy.allowedTools }),
        });
        const environment = yield* prepareChatEnvironment({
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          threadId: sideInput.threadId,
          environment: yield* launchEnvironment,
          model: modelSelection.model,
        });
        const sharedSkillsDir = yield* prepareClaudeSharedSkillsDirectory({
          homeDir: environment.HOME?.trim() || (yield* HostProcess.HomeDirectory),
          stateDir: path.dirname(attachmentsDir),
          cwd: runtimePolicy.cwd,
          settings: adapterOptions.settings,
          environment,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => undefined),
        );
        const options = makeClaudeQueryOptions({
          isSubagent: sideInput.isSubagent === true,
          subagentsEnabled: yield* SubagentsEnabled,
          modelSelection: modelSelection,
          nativeThreadId,
          threadId: sideInput.threadId,
          resume: true,
          takesOverChats: yield* takesOverChats,
          ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
          cwd: runtimePolicy.cwd,
          attachmentsDir,
          settings: adapterOptions.settings,
          environment,
          ...(sharedSkillsDir === undefined ? {} : { sharedSkillsDir }),
          tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
          ...(mcpOverrides.sdkSettings === undefined
            ? {}
            : { sdkSettings: mcpOverrides.sdkSettings }),
          ...(mcpOverrides.allowedTools === undefined
            ? {}
            : { allowedTools: mcpOverrides.allowedTools }),
          ...(mcpOverrides.mcpServers === undefined ? {} : { mcpServers: mcpOverrides.mcpServers }),
          permissionMode: queryPolicy.permissionMode,
          // A side question answers from context; it never runs a tool.
          canUseTool: async () => ({
            behavior: "deny",
            message: "Side questions cannot use tools.",
          }),
        });
        const session = yield* queryRunner.open({
          threadId: sideInput.threadId,
          providerSessionId:
            providerThread.providerSessionId ??
            ProviderSessionId.make(`side-chat:${nativeThreadId}`),
          options: {
            ...(yield* withClaudeCommandsOnFirstUse(
              options,
              yield* mcpSessions.read(sideInput.threadId),
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )),
            forkSession: true,
          },
        });
        forkedSession = session;
        forkedKey = key;
        return session;
      });
      const scope = yield* Effect.scope;
      const askLive = (
        current: ProviderAdapter.ProviderAdapterV2SideChatCurrent,
        question: string,
        onRetry: (retry: ClaudeSideQuestionRetry) => Effect.Effect<void>,
      ) =>
        current.liveRuntime?.askSideQuestion === undefined
          ? Effect.succeed(Option.none<ProviderAdapter.ProviderAdapterV2SideQuestionAnswer>())
          : current.liveRuntime.askSideQuestion({
              providerThread: current.providerThread,
              runtimePolicy: current.runtimePolicy ?? sideInput.runtimePolicy,
              question,
              history: [...history],
              onRetry,
            });
      return {
        kind: "btw" as const,
        ask: ({ prompt, onUpdate }) =>
          Effect.gen(function* () {
            const current: ProviderAdapter.ProviderAdapterV2SideChatCurrent =
              sideInput.current === undefined
                ? {
                    providerThread: sideInput.providerThread,
                    ...(sideInput.liveRuntime === undefined
                      ? {}
                      : { liveRuntime: sideInput.liveRuntime }),
                  }
                : yield* sideInput.current;
            const answer = Effect.gen(function* () {
              let retried = false;
              const showRetry = (label: string, status: "running" | "completed") =>
                onUpdate({ type: "activity", activity: { id: "provider-retry", label, status } });
              const live = yield* askLive(current, prompt, (retry) => {
                retried = true;
                return showRetry(
                  `Claude's servers are busy, trying again (${retry.attempt} of ${retry.maxAttempts})`,
                  "running",
                );
              });
              if (retried) yield* showRetry("Claude's servers were busy for a moment", "completed");
              if (Option.isSome(live)) return live.value.response;
              const session = yield* openForkedSession(current).pipe(Scope.provide(scope));
              if (session.askSideQuestion === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "This Claude Code cannot answer side questions",
                });
              }
              return (yield* session.askSideQuestion(prompt, [...history]))?.response ?? "";
            });
            const response = yield* current.permissionsTightened === undefined
              ? answer
              : Effect.raceFirst(
                  answer,
                  current.permissionsTightened.pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: CLAUDE_PROVIDER,
                          detail:
                            "The agent's permissions changed, so the side answer stopped. Ask again.",
                        }),
                      ),
                    ),
                  ),
                ).pipe(Effect.onError(() => closeFork()));
            // Kept out of the history: the API takes no empty message.
            if (response.trim() === "") {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude gave no answer",
              });
            }
            history.push({ question: prompt, response });
            yield* onUpdate({ type: "text", text: response });
            return response;
          }).pipe(
            Effect.mapError((cause) =>
              isProviderAdapterV2Error(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude could not answer the side question",
                    cause,
                  }),
            ),
          ),
      } satisfies ProviderAdapter.ProviderAdapterV2SideChat;
    }),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("ClaudeAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const readProgram = yield* claudeProgramReader(
          adapterOptions.settings.binaryPath,
          adapterOptions.environment,
        );
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const newPromptUuid = () =>
          crypto.randomUUIDv4().pipe(
            Effect.filterOrFail(isClaudePromptUuid),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Failed to allocate a Claude prompt uuid.",
                  payload: cause,
                }),
            ),
          );
        const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
        // Skills with hooks as of the last skill scan; Claude reloads edited skills too.
        const hookSkills = new Set<string>();
        // Told when Claude's servers refuse the side question in flight and the CLI asks again.
        let sideQuestionRetry:
          | ((retry: ClaudeSideQuestionRetry) => Effect.Effect<void>)
          | undefined;
        const requestsAwaitingTurn = new Set<Deferred.Deferred<ActiveClaudeTurnContext>>();
        let keepWarm: ProviderAdapter.ProviderSessionKeepWarmHandle | undefined;
        let latestModelRequest:
          | { contextTokens: number; cacheTtlMs: number | undefined; completedAtMs: number }
          | undefined;
        let cacheTtlMs: number | undefined;
        let cacheModel: string | undefined;
        // Foreground Bash calls whose output file is being tailed, by tool_use_id.
        const taskOutputTails = new Map<
          string,
          { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
        >();
        let taskOutputRoots = claudeTaskOutputRoots(adapterOptions.environment, path);
        let taskOutputCwd = input.runtimePolicy.cwd;
        // Waits for the tail's last read so its output lands before the call settles.
        const stopTaskOutputTail = (toolUseId: string) =>
          Effect.suspend(() => {
            const tail = taskOutputTails.get(toolUseId);
            if (tail === undefined) return Effect.void;
            taskOutputTails.delete(toolUseId);
            return Deferred.succeed(tail.stop, undefined).pipe(
              Effect.andThen(Fiber.await(tail.fiber)),
              Effect.asVoid,
            );
          });
        const sdkMessageLock = yield* Semaphore.make(1);
        // The streamed frame being handled under that lock, and when it arrived.
        let streamedFrame: SDKMessage | undefined;
        let streamedFrameArrivedAt: DateTime.Utc | undefined;
        /**
         * Remembers a streamed frame's arrival. Only the steps that can hold a frame for later call
         * this: one WeakMap entry for every streamed word is dear to make and to collect.
         */
        const rememberStreamedFrame = (message: SDKMessage) => {
          if (message === streamedFrame && streamedFrameArrivedAt !== undefined) {
            claudeFrameArrivals.set(message, streamedFrameArrivedAt);
          }
        };
        // A turn and a keep-warm open must never start two processes on one native session.
        const queryOpenLock = yield* Semaphore.make(1);
        // Claude reports a stopped workflow's members as failed; this is the only evidence it was Stop.
        const workflowStopRequestedAt = new Map<string, number>();
        // Survives turn settle: members mostly finish after the launching
        // turn has ended, and each transition must be emitted exactly once.
        const workflowMemberStates = yield* Ref.make(
          new Map<
            string,
            {
              readonly status: OrchestrationV2Subagent["status"];
              readonly attempt: number;
              /** Digest of the last emitted transcript answer, not the text: it can run to the transcript cap. */
              readonly transcriptAnswerDigest: string | undefined;
              readonly transcriptReadAttempts: number;
              readonly finalTranscriptRead: boolean;
              readonly result: string | undefined;
              readonly label: string;
              readonly prompt: string;
              readonly model: string;
              readonly createdAt: DateTime.Utc;
              readonly startedAt: DateTime.Utc | null;
              readonly completedAt: DateTime.Utc | null;
            }
          >(),
        );
        const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
        // Opening a CLI does not prove it created a session. A fresh process can die before init.
        const openedNativeThreads = new Set<string>();
        const pdfBudgets = new Map<string, ReturnType<typeof makeClaudeAttachmentBudget>>();
        const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
        // Claude 5 task tools edit one list per native session, across turns.
        const taskListsBySession = yield* Ref.make(new Map<string, ClaudeTaskList>());
        const readClaudeTaskList = Effect.fn("ClaudeAdapterV2.readTaskList")(
          function* (sessionId: string) {
            const configDir = historyConfigDir(input.runtimePolicy.cwd);
            if (configDir === undefined) return undefined;
            const directory = path.join(configDir, "tasks", sessionId);
            const names = yield* fileSystem.readDirectory(directory);
            const files = yield* Effect.forEach(
              names.filter((name) => name.endsWith(".json")),
              (name) => fileSystem.readFileString(path.join(directory, name)),
            );
            const tasks = claudeStoredTaskList(files);
            return tasks.size === 0 ? undefined : tasks;
          },
          Effect.orElseSucceed(() => undefined),
        );
        const providerRetries = yield* Ref.make(
          new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
        );
        const pendingRuntimeRequests = yield* Ref.make(
          new Map<string, PendingClaudeRuntimeRequest>(),
        );
        // Background-task wake support. Claude can settle a turn while a
        // local_bash background task keeps running; the CLI later re-invokes
        // the model (a "wake turn") on the same query stream with no active
        // provider turn. These refs track pending background tasks, buffer
        // wake messages until a continuation run attaches, and remember where
        // to dispatch that run.
        const lastTurnRouteByNativeThread = yield* Ref.make(
          new Map<
            string,
            { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }
          >(),
        );
        const clock = yield* Clock.Clock;
        // Roster snapshots replace task objects. Carry the first observation across
        // replacements without retaining a completed task or changing the wire shape.
        const firstSeen = new WeakMap<OrchestrationV2PendingBackgroundTask, number>();
        const noteStart = (
          task: OrchestrationV2PendingBackgroundTask,
          previous?: OrchestrationV2PendingBackgroundTask,
        ) => {
          firstSeen.set(
            task,
            (previous && firstSeen.get(previous)) ?? clock.currentTimeMillisUnsafe(),
          );
        };
        // Authoritative + incremental background-task roster for post-settle
        // Waiting UI. Outer key is native Claude session id so concurrent
        // provider threads on one runtime cannot share or clear each other.
        const pendingBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
        );
        // Wake eligibility is separate from the Waiting roster. It survives
        // empty background_tasks_changed levels (SDK: empty level can precede
        // task_notification) and is consumed when the first idle notification
        // is buffered/offered so duplicates cannot re-buffer. A short-lived
        // replay tombstone then covers continuation drain classification so
        // local_bash is never projected as a subagent; the tombstone is
        // cleared after that drained notification is processed. Both sets
        // clear on CLI process open/replacement and failed/interrupted turns.
        const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Last known provider-thread payload per native session, used to emit
        // roster-only provider_thread.updated events between turns without
        // resurrecting an active status after root settlement.
        const lastProviderThreadByNativeThread = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        // Native `/goal` per session, seeded from the persisted provider thread.
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        // Turns whose model output met an active goal's Stop hook check at its end.
        const goalCheckedTurns = new Set<string>();
        // Subagent registry that survives turn settle: a background subagent
        // (Agent with run_in_background) can complete after the root turn
        // ended, and its task_notification must both count as wake evidence
        // and hydrate the original subagent node instead of being dropped.
        const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
        // Subagent frames carry only parent_tool_use_id. Frames that outlive
        // the turn that launched the subagent (wake drain, later turns) resolve
        // their subagent through this index into sessionSubagentsByTaskId.
        const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
        // A subagent's tool calls can outlive the turn that started them, so
        // they live here rather than on a turn context: a turn that ends while
        // one runs neither fails it nor hides it from the turn that follows.
        // Another call can carry the same id, so a subagent's are kept under its own chat: the
        // one thing its launch, its resumes and its frames all lead to.
        const toolCallKey = (childThreadId: ThreadId | undefined, nativeItemId: string) =>
          childThreadId === undefined ? nativeItemId : `${childThreadId}\0${nativeItemId}`;
        const keyOfToolCall = (toolCall: ActiveClaudeToolCall) =>
          toolCallKey(
            toolCall.runId === null ? toolCall.threadId : undefined,
            toolCall.nativeItemId,
          );
        const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
        // Before task_started the permission callback may be the only frame naming a refused tool.
        const earlySubagentRequests = new Map<
          string,
          { toolName: string; toolInput: ClaudeNativeToolInput }
        >();
        // The latest calls that ended. A result can come after the turn closed its call, or
        // twice: it then belongs to that call's row, not to a nameless new one.
        const closedToolCalls = new Map<
          string,
          { call: ActiveClaudeToolCall; endedWithSubagent: boolean }
        >();
        const rememberClosedToolCall = (
          toolCall: ActiveClaudeToolCall,
          endedWithSubagent = false,
        ) => {
          const key = keyOfToolCall(toolCall);
          closedToolCalls.delete(key);
          closedToolCalls.set(key, { call: toolCall, endedWithSubagent });
          if (closedToolCalls.size > 64)
            closedToolCalls.delete(closedToolCalls.keys().next().value!);
        };
        // Permission callbacks can allocate the row before its frame arrives. Deduplicate
        // the frames themselves, including results that would otherwise close a newer call.
        const recentToolFrames = new Set<string>();
        const replayedToolFrame = (
          kind: "start" | "result" | "task_started" | "task_notification",
          uuid: string | undefined,
          callKey: string,
        ) => {
          if (uuid === undefined) return false;
          const key = `${kind}:${uuid}:${callKey}`;
          if (recentToolFrames.has(key)) return true;
          recentToolFrames.add(key);
          if (recentToolFrames.size > 128)
            recentToolFrames.delete(recentToolFrames.values().next().value!);
          return false;
        };
        /** By the subagent's own chat. */
        const subagentRetries = new Map<ThreadId, ActiveClaudeSubagentRetry>();
        // Launches seen before their task_started. A running subagent's Agent
        // call can be projected while the root is idle and its task_started
        // only in the continuation turn, so these outlive a turn too.
        const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
        // The turn that settled last on each native thread. While the root is
        // idle, a running subagent's frames are projected through it at once
        // instead of waiting in the wake buffer for a continuation run.
        const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
        const subagentStopOutcomes = new Map<
          string,
          Deferred.Deferred<ProviderAdapter.ProviderAdapterV2SubagentOutcome>
        >();
        // An idle outcome stays buffered for the parent's wake, but must not
        // settle the child again after that child resumes.
        const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
        /** By task id: the end a subagent reported while its own background work still ran. */
        const heldSubagentOutcomes = new Map<
          string,
          Extract<SDKMessage, { readonly subtype: "task_notification" }>
        >();
        // Idle resumes pre-open the registry before their continuation attaches.
        // Keep that evidence separate from repeated starts of a still-running task.
        const resumedSubagentStarts = new WeakSet<SDKMessage>();
        // Subagent frames can precede the task_started that registers their
        // subagent (the same race rememberPendingClaudeSubagentLaunch covers).
        // They wait here and replay once task_started registers the owner.
        const pendingSubagentFramesByToolUseId = yield* Ref.make(
          new Map<string, ReadonlyArray<SDKMessage>>(),
        );
        const hasWakeMessages = (messages: ReadonlyArray<SDKMessage>) =>
          messages.some(({ type }) => type === "user" || type === "assistant" || type === "result");
        // Only a generic wake can be the empty follow-up. A named command, monitor or
        // timer keeps its notification even when Claude has nothing to say about it.
        const handbackWakeStarts = new WeakSet<SDKMessage>();
        const wakeFrameQueries = new WeakMap<SDKMessage, ClaudeAgentSdkQuerySession>();
        const wakeBuffers = yield* Ref.make(
          new Map<
            string,
            {
              readonly messages: ReadonlyArray<SDKMessage>;
              readonly detail: string | null;
              readonly startedAtMs: number;
              // A prompt's turn took this wake in, so its own result never comes.
              readonly absorbed?: boolean;
            }
          >(),
        );
        // Claude runs one root turn at a time, so a prompt's result also ends any
        // wake that was still waiting for its own. The continuation run that
        // replays such a wake must settle without waiting for one.
        const markAbsorbedWake = (nativeThreadId: string) =>
          Ref.update(wakeBuffers, (current) => {
            const buffered = current.get(nativeThreadId);
            if (buffered === undefined) return current;
            const lastResult = buffered.messages.findLastIndex((entry) => entry.type === "result");
            const openWake = buffered.messages
              .slice(lastResult + 1)
              .some(
                (entry) =>
                  isClaudeTurnStartMessage(entry) ||
                  ((entry.type === "assistant" || entry.type === "user") &&
                    parentToolUseIdFromSdkMessage(entry) === null),
              );
            return openWake
              ? new Map(current).set(nativeThreadId, { ...buffered, absorbed: true })
              : current;
          });
        // Background work that ended and has not been named by a wake offer yet,
        // by native thread and task id, with the user turn it ended in. Claude's
        // wake result carries no task id, and its wake can run after a prompt the
        // user queued meanwhile, so reports survive one user turn and then expire:
        // a notification Claude folded into its own turn cannot name a later wake.
        // One Ref holds both, so a report cannot be stamped with a turn that
        // has already been superseded.
        const wakeReportsByNativeThread = yield* Ref.make<{
          readonly userTurns: ReadonlyMap<string, number>;
          readonly reports: ReadonlyMap<
            string,
            ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
          >;
        }>({ userTurns: new Map(), reports: new Map() });
        // Subagents Claude started in the background. Only their ends wake the root.
        const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Subagents another subagent started (spawn_depth above 1). Claude
        // reports their end to the owning subagent, so it never wakes the root.
        const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isNestedSubagentTask = (taskId: string) =>
          Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));
        const recordWakeReport = (
          nativeThreadId: string,
          taskId: string,
          report: BackgroundWorkReport,
        ) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
            userTurns,
            reports: new Map(reports).set(
              nativeThreadId,
              new Map(reports.get(nativeThreadId)).set(taskId, {
                report,
                turn: userTurns.get(nativeThreadId) ?? 0,
              }),
            ),
          }));
        const startUserTurnForWakeReports = (nativeThreadId: string) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
            const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns: updatedTurns, reports };
            const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
            const updatedReports = new Map(reports);
            if (kept.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, kept);
            return { userTurns: updatedTurns, reports: updatedReports };
          });
        /** Removes and returns a thread's reports. */
        const takeWakeReports = (nativeThreadId: string) =>
          Ref.modify(wakeReportsByNativeThread, (current) => {
            const taken = current.reports.get(nativeThreadId);
            if (taken === undefined) return [taken, current] as const;
            const reports = new Map(current.reports);
            reports.delete(nativeThreadId);
            return [taken, { userTurns: current.userTurns, reports }] as const;
          });
        const clearWakeReports = (nativeThreadId: string) =>
          takeWakeReports(nativeThreadId).pipe(Effect.asVoid);
        // Last roster entry per opaque task. An empty roster level can land before
        // the task's notification, and the wake still needs to name the task.
        const lastKnownOpaqueTasks = yield* Ref.make(
          new Map<string, OrchestrationV2PendingBackgroundTask>(),
        );
        // Live Claude monitors. A Monitor call waits in `calls` until its
        // task_started links it to a task, or its tool_result ends the call
        // without one. A task stays in `tasks` until it leaves its native
        // thread's roster or its task_notification arrives, so a monitor is
        // never forgotten while it runs.
        const claudeMonitors = yield* Ref.make<{
          readonly calls: ReadonlySet<string>;
          readonly tasks: ReadonlyMap<
            string,
            { readonly toolUseId: string; readonly nativeThreadId: string }
          >;
        }>({ calls: new Set(), tasks: new Map() });
        const trackClaudeMonitorCalls = (message: SDKMessage) => {
          const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
            toolUse.name === "Monitor" ? [toolUse.id] : [],
          );
          const returned = [
            ...claudeToolResultBlocksFromAssistantMessage(message),
            ...claudeToolResultBlocksFromUserMessage(message),
          ].map((toolResult) => toolResult.tool_use_id);
          if (started.length === 0 && returned.length === 0) return Effect.void;
          return Ref.update(claudeMonitors, (current) => {
            // A replayed tool_use frame must not reopen a call whose task already started.
            const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
            const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
            const closed = returned.filter((id) => current.calls.has(id));
            if (opened.length === 0 && closed.length === 0) return current;
            const calls = new Set([...current.calls, ...opened]);
            for (const id of closed) calls.delete(id);
            return { ...current, calls };
          });
        };
        /** True when a Monitor call started this task; links the task to that call. */
        const isClaudeMonitorTask = (input: {
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
        }) =>
          Ref.modify(claudeMonitors, (current) => {
            if (current.tasks.has(input.taskId)) return [true, current] as const;
            if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
              return [false, current] as const;
            }
            const calls = new Set(current.calls);
            calls.delete(input.toolUseId);
            const tasks = new Map(current.tasks).set(input.taskId, {
              toolUseId: input.toolUseId,
              nativeThreadId: input.nativeThreadId,
            });
            return [true, { calls, tasks }] as const;
          });
        /** Drops monitor tasks that ended: gone from the thread's roster, or notified. */
        const endClaudeMonitorTasks = (
          ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
        ) =>
          Ref.modify(claudeMonitors, (current) => {
            const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
            if (endedIds.length === 0) return [current.tasks, current] as const;
            const tasks = new Map(current.tasks);
            for (const [taskId] of endedIds) tasks.delete(taskId);
            return [tasks, { ...current, tasks }] as const;
          });
        const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
          status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";
        // Reads the roster, so call it before the notification clears the task from it.
        const opaqueTaskWakeReport = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
        ): Effect.fn.Return<BackgroundWorkReport> {
          const task =
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
          yield* Ref.update(lastKnownOpaqueTasks, (current) => {
            if (!current.has(message.task_id)) return current;
            const updated = new Map(current);
            updated.delete(message.task_id);
            return updated;
          });
          const outcome = claudeTaskOutcome(message.status);
          const label = task?.description;
          switch (task?.kind) {
            case "subagent":
              return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
            case "monitor":
            case "background_task":
              return { kind: task.kind, label, outcome };
            case "command":
            case undefined:
              // Only local_bash is opaque background work today.
              return { kind: "command", label, outcome };
          }
        });
        const requestedContinuations = yield* Ref.make(new Map<string, symbol>());
        // ExitPlanMode plans whose permission callback fired while the tool's
        // root frames were held for a prompt echo. Each projects when its
        // tool_use frame is handled, in whichever run that frame is routed
        // to (the prompt's turn, or the continuation that drains a wake).
        const heldProposedPlansByToolUseId = new Map<string, string>();
        // The SDK can change session id on the same query. Its tasks and in-flight
        // wake callbacks keep their original map keys for the life of the runtime.
        const routingIdByAdoptedSession = new Map<string, string>();
        const adoptedSessionByRoutingId = new Map<string, string>();
        const routingNativeThreadId = (nativeId: string) =>
          routingIdByAdoptedSession.get(nativeId) ?? nativeId;
        const currentNativeSessionId = (routingId: string) =>
          adoptedSessionByRoutingId.get(routingId) ?? routingId;
        const canonicalProviderThread = (providerThread: OrchestrationV2ProviderThread) => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          if (nativeId == null) return providerThread;
          const current = currentNativeSessionId(routingNativeThreadId(nativeId));
          if (nativeId === current) return providerThread;
          return {
            ...providerThread,
            nativeThreadRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: current,
              strength: "strong" as const,
            },
            nativeConversationHeadRef: null,
          };
        };
        const getRoutingNativeThreadId = (providerThread: OrchestrationV2ProviderThread) =>
          getNativeThreadId(providerThread).pipe(Effect.map(routingNativeThreadId));
        const runtimeContext = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(runtimeContext);

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
          if (event.type === "provider_thread.updated") {
            const providerThread = canonicalProviderThread(event.providerThread);
            const budget = pdfBudgets.get(
              routingNativeThreadId(providerThread.nativeThreadRef?.nativeId ?? ""),
            );
            event = { ...event, providerThread };
            if (budget !== undefined) {
              event = {
                ...event,
                providerThread: {
                  ...event.providerThread,
                  nativeMetadata: {
                    ...event.providerThread.nativeMetadata,
                    claudeAttachmentBudget: {
                      bytesUsed: budget.committed.bytes,
                      pagesUsed: budget.committed.pages,
                    },
                  },
                },
              };
            }
          }
          return Effect.sync(() => void Queue.offerUnsafe(events, event));
        };

        const publishContextUsage = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          tokenUsage: NonNullable<OrchestrationV2ProviderTurn["tokenUsage"]>,
        ) {
          // A process's local window can be smaller than the model catalog.
          // Never share this setting with other chats using the same model.
          const live = yield* Ref.get(queryContext);
          const limits = live?.lastTurn === context ? live.contextLimits : undefined;
          if (limits) tokenUsage = { ...tokenUsage, ...limits };
          const adopted = adoptedCompactions.get(context.nativeThreadId);
          if (
            adopted !== undefined &&
            tokenUsage.inputTokens !== undefined &&
            tokenUsage.inputTokens > 0
          ) {
            adopted.inputTokens ??= tokenUsage.inputTokens;
            if (
              shouldPrepareBackgroundCompaction(
                tokenUsage,
                limits?.autoCompactThreshold,
                adopted.inputTokens,
              )
            )
              adoptedCompactions.delete(context.nativeThreadId);
          }
          context.measuredContext = tokenUsage;
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            providerTurn: {
              id: context.providerTurnId,
              providerThreadId: context.input.providerThread.id,
              nodeId: context.input.rootNodeId,
              runAttemptId: context.input.attemptId,
              nativeTurnRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: context.nativeTurnId,
                strength: "strong",
              },
              ordinal: context.providerTurnOrdinal,
              status: "running",
              startedAt: context.startedAt,
              completedAt: null,
              ...claudeGenerationField(context),
              tokenUsage,
            },
          });
        });

        // Reports one root request's usage as the current context. Usage
        // without input is a placeholder, never a measurement.
        const emitContextUsage = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          usage: ClaudeMessageUsage,
        ) {
          const now = yield* DateTime.now;
          const tokenUsage = claudeProviderTurnTokenUsage(
            usage,
            getModelContextWindow(context.input.modelSelection) ?? null,
            DateTime.formatIso(now),
          );
          if (tokenUsage.inputTokens <= 0) return;
          const model = context.streamUsage?.model;
          if (cacheModel !== model) cacheTtlMs = undefined;
          cacheModel = model;
          cacheTtlMs =
            (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0
              ? 5 * 60_000
              : (tokenUsage.promptCacheTtlMs ?? cacheTtlMs);
          latestModelRequest = {
            contextTokens: tokenUsage.usedTokens,
            cacheTtlMs,
            completedAtMs: DateTime.toEpochMillis(now),
          };
          yield* publishContextUsage(context, tokenUsage);
        });

        const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            nativeThreadId,
          );
          if (providerThread === undefined) return;
          const active = yield* Ref.get(activeTurn);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: {
              ...providerThread,
              status: active?.nativeThreadId === nativeThreadId ? "active" : providerThread.status,
              updatedAt: yield* DateTime.now,
            },
          });
        });

        /** What is left of the attachment budget's use after Claude compacted the session. */
        const attachmentsKeptByCompaction = Effect.fn(
          "ClaudeAdapterV2.attachmentsKeptByCompaction",
        )(
          function* (
            nativeThreadId: string,
            used: { readonly pages: number; readonly bytes: number },
            metadata: Extract<SDKMessage, { subtype: "compact_boundary" }>["compact_metadata"],
          ) {
            const messages = metadata.preserved_messages;
            if (messages === undefined && metadata.preserved_segment === undefined)
              return { pagesUsed: 0, bytesUsed: 0 };
            if (messages === undefined) return undefined;
            // Not worth reading the transcript for while there is plenty of room.
            if (
              used.pages * 4 < CLAUDE_ATTACHMENT_MAX_PAGES &&
              used.bytes * 4 < CLAUDE_ATTACHMENT_MAX_BYTES
            )
              return undefined;
            const transcriptPath = yield* locateClaudeTranscript(
              currentNativeSessionId(nativeThreadId),
            );
            if (transcriptPath === undefined) return undefined;
            const { size } = yield* fileSystem.stat(transcriptPath);
            const end = yield* fileSystem
              .stream(transcriptPath, {
                offset: Math.max(0, Number(size) - CLAUDE_KEPT_MESSAGES_MAX_BYTES),
              })
              .pipe(Stream.decodeText, Stream.mkString);
            const entries = claudeEntriesByUuid(end, messages.uuids);
            return entries && claudeRetainedBudget(entries);
          },
          Effect.orElseSucceed(() => undefined),
        );

        // Claude emits retry progress but no recovered frame; the next
        // assistant message is the first reliable evidence of recovery.
        const completeProviderRetry = Effect.fn("ClaudeAdapterV2.completeProviderRetry")(function* (
          context: ActiveClaudeTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry === undefined) return;
          yield* Fiber.interrupt(providerRetry.expiryWatch);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: CLAUDE_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              itemOrdinal: providerRetry.itemOrdinal,
              failure: providerRetry.failure,
              retry: providerRetry.retry,
              status: "completed",
              startedAt: providerRetry.startedAt,
              updatedAt,
            }),
          });
        });

        // Stops a turn the provider stopped answering; its interrupted end settles as failed.
        const failStalledTurn = Effect.fn("ClaudeAdapterV2.failStalledTurn")(function* (
          context: ActiveClaudeTurnContext,
          failure: OrchestrationV2ProviderFailure,
        ) {
          // A user Stop already in flight keeps its interrupted outcome.
          if (
            (yield* Ref.get(activeTurn)) !== context ||
            (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
          )
            return;
          context.stalledFailure = failure;
          yield* interruptTurn({
            providerThread: context.input.providerThread,
            providerTurnId: context.providerTurnId,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-stalled-turn-stop-failed", { cause }),
            ),
          );
        });

        // The CLI bounds the number of attempts. Each retry restarts the silence timeout.
        const failExpiredProviderRetry = Effect.fn("ClaudeAdapterV2.failExpiredProviderRetry")(
          function* (context: ActiveClaudeTurnContext, attemptAt: DateTime.Utc) {
            const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            if (retry?.lastAttemptAt !== attemptAt) return;
            yield* failStalledTurn(context, { ...retry.failure, retryable: false });
          },
        );

        const clearUnansweredRequestTimer = (context: ActiveClaudeTurnContext) => {
          context.unansweredRequestSince = undefined;
          const fiber = context.unansweredRequestFiber;
          context.unansweredRequestFiber = undefined;
          return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
        };

        // Partial messages are on, so a started prompt or a sent request streams within seconds.
        // A gateway can hold the request open without ever letting the CLI time out and retry.
        const failUnansweredRequest = Effect.fn("ClaudeAdapterV2.failUnansweredRequest")(function* (
          context: ActiveClaudeTurnContext,
          since: DateTime.Utc,
        ) {
          if (context.unansweredRequestSince !== since) return;
          context.unansweredRequestFiber = undefined;
          yield* failStalledTurn(
            context,
            makeProviderFailure({
              class: "transport_error",
              code: "claude_request_unanswered",
              message: `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`,
              retryable: false,
            }),
          );
        });

        const rememberProviderThread = (providerThread: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId === undefined || nativeThreadId === null) {
              return;
            }
            yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
              new Map(current).set(
                routingNativeThreadId(nativeThreadId),
                canonicalProviderThread(providerThread),
              ),
            );
          });

        const adoptNativeSession = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          providerThread: OrchestrationV2ProviderThread,
          nativeId: string,
        ) {
          if (
            live.stopping ||
            (yield* Ref.get(queryContext))?.query !== live.query ||
            !/^[a-z0-9_-]+$/iu.test(nativeId) ||
            currentNativeSessionId(live.nativeThreadId) === nativeId
          )
            return;
          routingIdByAdoptedSession.set(nativeId, live.nativeThreadId);
          adoptedSessionByRoutingId.set(live.nativeThreadId, nativeId);
          const active = yield* Ref.get(activeTurn);
          const settled = settledTurnByNativeThread.get(live.nativeThreadId);
          for (const turn of [active, settled]) {
            if (turn == null || turn.nativeThreadId !== live.nativeThreadId) continue;
            turn.input = {
              ...turn.input,
              providerThread: canonicalProviderThread(turn.input.providerThread),
            };
            turn.nativeMessageCursor = null;
          }
          // `/clear` leaves nothing behind. A start-up retry sends its message again.
          const budget = pdfBudgets.get(live.nativeThreadId);
          if (
            budget !== undefined &&
            /^\s*\/(clear|reset|new)\b/.test(active?.input.message.text ?? "")
          )
            budget.committed = { pages: 0, bytes: 0 };
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            live.nativeThreadId,
          );
          const adopted = canonicalProviderThread(remembered ?? providerThread);
          yield* rememberProviderThread(adopted);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: { ...adopted, updatedAt: yield* DateTime.now },
          });
        });

        const rosterForNativeThread = (
          all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
          nativeThreadId: string,
        ): Map<string, OrchestrationV2PendingBackgroundTask> =>
          all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

        const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
          Ref.get(pendingBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const taskIdSetForNativeThread = (
          all: ReadonlyMap<string, Set<string>>,
          nativeThreadId: string,
        ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

        const addTaskIdsToNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          Ref.update(ref, (current) => {
            if (taskIds.length === 0) {
              return current;
            }
            const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
            let changed = false;
            for (const taskId of taskIds) {
              if (!next.has(taskId)) {
                next.add(taskId);
                changed = true;
              }
            }
            return changed ? new Map(current).set(nativeThreadId, next) : current;
          });

        const clearTaskIdFromNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.update(ref, (current) => {
            const existing = taskIdSetForNativeThread(current, nativeThreadId);
            if (!existing.has(taskId)) {
              return current;
            }
            const next = new Set(existing);
            next.delete(taskId);
            const updated = new Map(current);
            if (next.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, next);
            }
            return updated;
          });

        const clearNativeThreadTaskIdSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
        ) =>
          Ref.update(ref, (current) => {
            if (!current.has(nativeThreadId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        // First-notification wake offering only: not the Waiting roster and
        // not the post-buffer replay tombstone.
        const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        // Classify a task_notification as opaque local_bash (not a subagent):
        // live roster, still-eligible first notification, or short-lived
        // replay tombstone left after the idle notification was buffered.
        const isKnownOpaqueBackgroundTaskOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Effect.gen(function* () {
            if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(
              nativeThreadId,
              taskId,
            );
          });

        // Admit onto wake eligibility only. Replay tombstones are created when
        // the first idle notification is buffered, not at task start.
        const markWakeEligibleOpaqueBackgroundTasks = (
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          addTaskIdsToNativeThreadSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
            taskIds,
          );

        // After the first idle opaque notification is buffered/offered: stop
        // further wake buffering for this task id, but keep a replay tombstone
        // until the continuation drain classifies the buffered notification.
        const consumeWakeEligibilityForBufferedNotification = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Effect.gen(function* () {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              [taskId],
            );
          });

        const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
          clearTaskIdFromNativeThreadSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
            taskId,
          );

        const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly status?: OrchestrationV2ProviderThread["status"];
        }) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: session.id,
            ...(input.status === undefined ? {} : { status: input.status }),
            pendingBackgroundTasks: claudePendingBackgroundTasksFromRoster(roster),
            ...(goalsByNativeThread.has(input.nativeThreadId)
              ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
              : {}),
            updatedAt: now,
          };
          yield* rememberProviderThread(providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread,
          });
        });

        /** Applies one root frame's goal signal and writes any change onto the provider thread. */
        const trackClaudeGoal = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly context: ActiveClaudeTurnContext;
          readonly message: SDKMessage;
        }) {
          const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
          if (
            current?.status === "active" &&
            input.message.type === "assistant" &&
            input.message.parent_tool_use_id === null &&
            input.message.message.model !== "<synthetic>"
          ) {
            goalCheckedTurns.add(input.context.providerTurnId);
          }
          const next = nextClaudeGoal(current, input.message);
          if (next === undefined || providerGoalsEqual(current, next)) return;
          goalsByNativeThread.set(input.nativeThreadId, next);
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            input.nativeThreadId,
          );
          if (providerThread === undefined) return;
          const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
          yield* rememberProviderThread(updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: updated,
          });
        });

        const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
          tasks.length === 0
            ? Effect.void
            : Ref.update(lastKnownOpaqueTasks, (current) => {
                const updated = new Map(current);
                for (const task of tasks) updated.set(task.taskId, task);
                // Bounded: an entry only outlives its task when no notification came.
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              });

        const replacePendingBackgroundTasks = (
          nativeThreadId: string,
          tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
        ) =>
          Effect.gen(function* () {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              const updated = new Map(current);
              if (tasks.length === 0) {
                updated.delete(nativeThreadId);
              } else {
                const previous = current.get(nativeThreadId);
                for (const task of tasks) noteStart(task, previous?.get(task.taskId));
                updated.set(
                  nativeThreadId,
                  new Map(tasks.map((task) => [task.taskId, task] as const)),
                );
              }
              return updated;
            });
            yield* rememberOpaqueTasks(tasks);
            // Empty level must not drop wake eligibility: notification may
            // still be in flight. Non-empty level admits new task ids to
            // wake eligibility only (replay tombstones are edge-created).
            if (tasks.length > 0) {
              yield* markWakeEligibleOpaqueBackgroundTasks(
                nativeThreadId,
                tasks.map((task) => task.taskId),
              );
            }
          });

        const upsertPendingBackgroundTask = (
          nativeThreadId: string,
          task: OrchestrationV2PendingBackgroundTask,
        ) =>
          Effect.gen(function* () {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              const roster = new Map(rosterForNativeThread(current, nativeThreadId));
              noteStart(task, roster.get(task.taskId));
              roster.set(task.taskId, task);
              return new Map(current).set(nativeThreadId, roster);
            });
            yield* rememberOpaqueTasks([task]);
            yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
          });

        const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
          Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
            const roster = rosterForNativeThread(current, nativeThreadId);
            if (!roster.has(taskId)) {
              return [false, current] as const;
            }
            const nextRoster = new Map(roster);
            nextRoster.delete(taskId);
            const updated = new Map(current);
            if (nextRoster.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, nextRoster);
            }
            return [true, updated] as const;
          });

        const clearPendingBackgroundTasksForNativeThread = (nativeThreadId: string) =>
          Effect.gen(function* () {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            // The thread's process died or its turn was stopped; those monitors never notify.
            yield* endClaudeMonitorTasks((_taskId, task) => task.nativeThreadId === nativeThreadId);
          });

        // Drop idle wake traffic for a dead native process so it cannot pin
        // session-wide pending work after sibling query replacement.
        const clearWakeStateForNativeThread = (nativeThreadId: string) =>
          Effect.gen(function* () {
            yield* clearWakeReports(nativeThreadId);
            yield* Ref.update(wakeBuffers, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* Ref.update(requestedContinuations, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
          });

        // Process-scoped level: SDK emits nothing at CLI start, so both the
        // Waiting roster and wake eligibility reset when a live query opens
        // or is replaced for this native thread. Opaque replay tombstones that
        // already covered buffered task_notification frames are restored so a
        // model/policy query replacement still classifies those local_bash
        // completions on continuation drain. Buffer membership alone must not
        // invent opaque classification: session-registered subagent
        // notifications share the same buffer.
        const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
          nativeThreadId: string,
          options?: {
            // openQuery during startTurn: activeTurn is not installed yet, but
            // ProviderTurnStartService already marked the provider thread active.
            readonly status?: OrchestrationV2ProviderThread["status"];
            readonly exitedUnexpectedly?: boolean;
            /** Subagents the root still waited for. The roster holds none. */
            readonly lostSubagents?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
          },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const hadRoster = roster.size > 0;
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
          const priorOpaqueTombstones = taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const bufferedTaskNotificationIds = new Set<string>();
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          if (buffered !== undefined) {
            for (const message of buffered.messages) {
              if (message.type === "system" && message.subtype === "task_notification") {
                bufferedTaskNotificationIds.add(message.task_id);
              }
            }
          }
          const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
            bufferedTaskNotificationIds.has(taskId),
          );
          if (options?.exitedUnexpectedly && remembered?.appThreadId != null) {
            const lost = new Map(roster);
            // An empty level may precede the terminal notification, or be the
            // final frame. Eligibility is consumed when the outcome is seen.
            const eligible = taskIdSetForNativeThread(
              yield* Ref.get(wakeEligibleBackgroundTasksByNativeThread),
              nativeThreadId,
            );
            for (const [id, task] of yield* Ref.get(lastKnownOpaqueTasks)) {
              if (eligible.has(id) && !lost.has(id)) lost.set(id, task);
            }
            // On SIGTERM Claude can announce a stopped command and exit before
            // starting the wake turn. A wake already offered owns its buffer.
            const requested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
            const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
            for (const id of bufferedTaskNotificationIds) {
              const report = reports?.get(id)?.report;
              if (requested || report?.outcome !== "cancelled") {
                lost.delete(id);
              } else if (report.kind !== "subagent" && priorOpaqueTombstones.has(id)) {
                lost.set(id, {
                  taskId: id,
                  kind: report.kind,
                  ...(report.label ? { description: report.label } : {}),
                });
              }
            }
            for (const task of options.lostSubagents ?? []) lost.set(task.taskId, task);
            if (lost.size > 0)
              yield* emitProviderEvent({
                type: "background_work.lost",
                driver: CLAUDE_PROVIDER,
                threadId: remembered.appThreadId,
                providerThreadId: remembered.id,
                tasks: [...lost.values()],
              });
          }
          yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
          yield* clearNativeThreadTaskIdSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
          );
          yield* clearNativeThreadTaskIdSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
          );
          if (preservedOpaqueTombstones.length > 0) {
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              preservedOpaqueTombstones,
            );
          }
          if (!hadRoster && !hadPersistedRoster) {
            return;
          }
          if (remembered === undefined) {
            return;
          }
          // Prefer an explicit starting-turn status so a successful openQuery
          // replacement clear cannot emit idle over an already-active thread.
          // Otherwise: between turns never resurrect active from process reset;
          // with a live activeTurn context, upgrade idle → active.
          const activeContext = yield* Ref.get(activeTurn);
          const status =
            options?.status ??
            (activeContext === null
              ? ("idle" as const)
              : remembered.status === "idle"
                ? ("active" as const)
                : remembered.status);
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: remembered,
            status,
          });
        });

        // A subagent's projection ids derive from its task id, so they are
        // the same whether this process created the subagent or not.
        const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}`,
          }),
          childRootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:thread-root`,
          }),
          childThreadId: idAllocator.derive.threadFromProviderThread({
            driver: CLAUDE_PROVIDER,
            nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
          }),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:subagent`,
          }),
        });

        const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const emitClaudeCompactionItem = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly status: "running" | "completed" | "failed" | "interrupted";
          readonly startedAt: DateTime.Utc;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        }) {
          const { context, nativeItemId, status } = input;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "strong",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              type: "compaction",
              driver: CLAUDE_PROVIDER,
              status,
              title:
                status === "running"
                  ? "Compacting context"
                  : status === "completed"
                    ? "Context compacted"
                    : status === "failed"
                      ? "Compaction failed"
                      : "Compaction stopped",
              startedAt: input.startedAt,
              completedAt: status === "running" ? null : now,
              updatedAt: now,
              ...(input.beforeTokenCount === undefined
                ? {}
                : { beforeTokenCount: input.beforeTokenCount }),
              ...(input.afterTokenCount === undefined
                ? {}
                : { afterTokenCount: input.afterTokenCount }),
            },
          });
        });
        const providerTurnPayload = (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
        }): OrchestrationV2ProviderTurn => ({
          id: input.context.providerTurnId,
          providerThreadId: input.context.input.providerThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: input.context.nativeMessageCursor ?? input.context.nativeTurnId,
            strength: "weak",
          },
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...claudeGenerationField(input.context),
        });

        const buildToolCallArtifacts = (input: {
          readonly itemKey: string;
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly classification: ClaudeToolClassification;
          readonly toolInput: ClaudeNativeToolInput;
          readonly threadId: ThreadId;
          readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
          readonly providerTurnId?: ProviderTurnId | null;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
          readonly ordinal: number;
          readonly output: ClaudeNativeToolOutput;
          readonly status: Extract<
            OrchestrationV2TurnItem["status"],
            "running" | "completed" | "failed" | "interrupted" | "cancelled"
          >;
          readonly startedAt: DateTime.Utc;
          readonly updatedAt: DateTime.Utc;
          readonly presentation: ClaudeToolPresentation | undefined;
          readonly toolNonExecutionKind?: string;
        }) => {
          const completedAt = input.status === "running" ? null : input.updatedAt;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.itemKey,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.itemKey,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const resolvedProviderTurnId =
            input.runId === null ? null : (input.providerTurnId ?? input.context.providerTurnId);
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.parentNodeId,
            rootNodeId: input.rootNodeId,
            kind: "tool_call",
            status: input.status,
            countsForRun: false,
            providerThreadId: input.runId === null ? null : input.context.input.providerThread.id,
            providerTurnId: resolvedProviderTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: input.startedAt,
            completedAt,
          };
          const readPath = ["read", "read file"].includes(input.classification.normalizedName)
            ? firstStringInputField(input.toolInput, ["file_path", "path"])?.trim()
            : undefined;
          const nativeToolInput = claudeNativeToolInputValue(input.toolInput);
          const searchTitle = ["grep", "glob", "ls"].includes(input.classification.normalizedName)
            ? formatSearchToolLabel({
                input:
                  nativeToolInput !== null &&
                  typeof nativeToolInput === "object" &&
                  !Array.isArray(nativeToolInput)
                    ? (nativeToolInput as Record<string, unknown>)
                    : undefined,
              })
            : undefined;
          const itemBase = {
            ...(input.toolNonExecutionKind === undefined
              ? {}
              : { toolNonExecutionKind: input.toolNonExecutionKind }),
            id: turnItemId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId,
            providerThreadId: input.runId === null ? null : input.context.input.providerThread.id,
            providerTurnId: resolvedProviderTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: input.ordinal,
            status: input.status,
            title:
              readPath !== undefined
                ? formatReadToolLabel(readPath)
                : (searchTitle ??
                  dynamicToolTitle(input.toolName, nativeToolInput) ??
                  input.presentation?.title ??
                  null),
            startedAt: input.startedAt,
            completedAt,
            updatedAt: input.updatedAt,
          } satisfies Pick<
            OrchestrationV2TurnItem,
            | "id"
            | "threadId"
            | "runId"
            | "nodeId"
            | "providerThreadId"
            | "providerTurnId"
            | "nativeItemRef"
            | "parentItemId"
            | "ordinal"
            | "status"
            | "title"
            | "startedAt"
            | "completedAt"
            | "updatedAt"
          >;
          const viewedImagePath =
            readPath &&
            readPath.length <= 4096 &&
            !/[\r\n]/.test(readPath) &&
            isWorkspaceImagePreviewPath(readPath)
              ? readPath
              : undefined;
          const itemType = input.classification.itemType;
          const webSearchPatterns = webSearchPatternsFromClaudeTool({
            toolInput: input.toolInput,
            output: input.output,
          });
          const webSearchResults = webSearchResultsFromClaudeOutput(input.output);
          const webFetchUrl = firstStringInputField(input.toolInput, ["url"])?.trim();
          const outputValue = claudeNativeToolOutputValue(input.output);
          const overviewAction =
            isOverviewThreadId(input.threadId) &&
            input.status === "completed" &&
            resolveT3McpToolId(input.toolName) === OVERVIEW_OFFER_ACTION_TOOL
              ? overviewOfferFromToolResult(outputValue)
              : undefined;
          const outputText =
            itemType === "command_execution"
              ? claudeCommandOutputText(input.output)
              : input.classification.normalizedName === "webfetch"
                ? claudeWebFetchOutputText(input.output)
                : claudeNativeToolOutputText(input.output);
          const turnItem: OrchestrationV2TurnItem =
            itemType === "command_execution"
              ? {
                  ...itemBase,
                  type: "command_execution",
                  input: commandInputFromClaudeTool(input.toolName, input.toolInput),
                  // A foreground result without is_error can quote errors from a file or log.
                  // The acknowledgement of a background command says nothing about its outcome.
                  ...(input.status === "completed" &&
                  input.toolNonExecutionKind === undefined &&
                  field(nativeToolInput, "run_in_background") !== true &&
                  field(outputValue, "backgroundTaskId") === undefined &&
                  field(outputValue, "interrupted") !== true
                    ? { outputIndicatesFailure: false }
                    : {}),
                  ...(outputText.length === 0 ? {} : { output: outputText }),
                }
              : itemType === "file_change"
                ? {
                    ...itemBase,
                    type: "file_change",
                    fileName: fileNameFromClaudeTool(input.toolName, input.toolInput),
                    ...(outputText.length === 0 ? {} : { diffStr: outputText }),
                  }
                : itemType === "web_search"
                  ? {
                      ...itemBase,
                      type: "web_search",
                      ...(webSearchPatterns.length === 0
                        ? {}
                        : { patterns: [...webSearchPatterns] }),
                      ...(webSearchResults.length > 0
                        ? { results: [...webSearchResults] }
                        : (input.classification.normalizedName === "webfetch" ||
                              input.status === "failed") &&
                            outputText.trim().length > 0
                          ? {
                              // Failed searches and WebFetch can return text without any hits.
                              results: [
                                {
                                  ...(webFetchUrl === undefined ? {} : { url: webFetchUrl }),
                                  snippet: searchResultPreview(outputText),
                                },
                              ],
                            }
                          : {}),
                    }
                  : {
                      ...itemBase,
                      type: "dynamic_tool",
                      ...(input.presentation?.toolIcon === undefined
                        ? {}
                        : { toolIcon: input.presentation.toolIcon }),
                      ...(input.presentation?.toolSource === undefined
                        ? {}
                        : { toolSource: input.presentation.toolSource }),
                      toolName: input.toolName,
                      ...claudeTaskOutputWait(input.toolName, input.toolInput, input.startedAt),
                      ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                      input: claudeNativeToolInputValue(input.toolInput),
                      ...(outputValue === undefined ? {} : { output: outputValue }),
                      ...(overviewAction === undefined ? {} : { overviewAction }),
                    };
          return { node, turnItem };
        };

        const emitToolCallArtifacts = Effect.fnUntraced(function* (artifacts: {
          readonly node: OrchestrationV2ExecutionNode;
          readonly turnItem: OrchestrationV2TurnItem;
        }) {
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        // A subagent launched before a server restart is missing from the
        // registry when SendMessage resumes it. The resume's task_started
        // names only the SendMessage call, while the resumed run's frames
        // carry the launch call as parent_tool_use_id, which only the CLI's
        // session storage still records. Registering the subagent as a
        // finished run lets the resume reopen it like an in-session resume:
        // same child thread, launch prompt kept, the new prompt appended.
        const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
          readonly title: string;
        }) {
          // An Agent launch never enters toolCalls, so a task_started under a
          // tracked tool call is a resume.
          if (
            resume.toolUseId === undefined ||
            findToolCall(resume.context, resume.toolUseId) === undefined ||
            resume.context.subagentsByTaskId.has(resume.taskId) ||
            (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
          ) {
            return;
          }
          const launchToolUseId = yield* queryRunner
            .subagentLaunchToolUseId({
              configDir: historyConfigDir(resume.context.input.runtimePolicy.cwd),
              sessionId: currentNativeSessionId(resume.nativeThreadId),
              agentId: resume.taskId,
              dir: resume.context.input.runtimePolicy.cwd,
              threadId: resume.context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
                  taskId: resume.taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
            return;
          }
          const ids = claudeSubagentIds(resume.context, resume.taskId);
          const now = yield* DateTime.now;
          const subagent: ActiveClaudeSubagent = {
            confirmedOutcome: undefined,
            foreground: false,
            childThread: null,
            task: {
              id: ids.nodeId,
              threadId: resume.context.input.threadId,
              runId: resume.context.input.runId,
              parentNodeId: resume.context.input.rootNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CLAUDE_PROVIDER,
              providerInstanceId: resume.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: ids.childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: resume.taskId,
                strength: "strong",
              },
              prompt: "",
              title: resume.title,
              model: null,
              result: null,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            rootNodeId: resume.context.input.rootNodeId,
            providerTurnId: resume.context.providerTurnId,
            childThreadId: ids.childThreadId,
            childRootNodeId: ids.childRootNodeId,
            turnItemId: ids.turnItemId,
            turnItemOrdinal: yield* resolveItemOrdinal(
              resume.context,
              `task:${resume.taskId}:subagent`,
            ),
            runToolUseId: launchToolUseId,
            // The launch's effort went with the old process. Without a task
            // modelSelection the child thread keeps the one it was given.
            effort: undefined,
            nextChildItemOrdinal: 100,
            resultItemOrdinal: null,
            resultNativeItemId: null,
            lastAssistantText: null,
            lastAssistantMessageId: null,
          };
          yield* Ref.update(sessionSubagentsByTaskId, (current) =>
            new Map(current).set(resume.taskId, subagent),
          );
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            new Map(current).set(launchToolUseId, resume.taskId),
          );
        });

        /**
         * Stamps each member with the thread it owns. Derived from the
         * coordinator's own child thread so the id inherits its provider-thread
         * scoping, and done here so the snapshot the clients read carries the
         * same id the projection emits.
         */
        const withWorkflowMemberThreadIds = (
          workflow: OrchestrationV2SubagentWorkflow,
          coordinatorChildThreadId: ThreadId,
        ): OrchestrationV2SubagentWorkflow => ({
          ...workflow,
          agents: workflow.agents.map((member) => ({
            ...member,
            childThreadId: idAllocator.derive.threadFromProviderThread({
              driver: CLAUDE_PROVIDER,
              nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
            }),
          })),
        });

        /** Emits one conversation message into a subagent's own thread. */
        const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
          readonly nativeItemId: string;
          readonly threadId: ThreadId;
          readonly senderThreadId?: ThreadId;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly role: "user" | "assistant";
          readonly text: string;
          readonly ordinal: number;
          readonly now: DateTime.Utc;
        }) {
          const artifacts = makeSubagentConversationArtifacts({
            messageId: idAllocator.derive.messageFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            turnItemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            threadId: input.threadId,
            ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
            rootNodeId: input.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeItemId,
              strength: "strong",
            },
            role: input.role,
            text: input.text,
            ordinal: input.ordinal,
            now: input.now,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        /**
         * Projects a workflow's members as ordinary subagents.
         *
         * A member is not a provider task — it exists only inside the
         * coordinator's progress snapshot — but everything the user expects
         * from a subagent (a thread to open, a prompt, an answer) is expressed
         * by the same events, so this emits exactly the sequence
         * updateClaudeSubagentNode emits rather than inventing a parallel
         * shape. Members hang off the coordinator's thread, not the run's, so
         * a fan-out of fifty does not bury the parent's lineage.
         */
        const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
          readonly coordinator: ActiveClaudeSubagent;
          readonly workflow: OrchestrationV2SubagentWorkflow;
        }) {
          const parentThread = input.coordinator.childThread;
          const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
          if (parentThread === null || taskId === undefined || taskId === null) return;
          const now = yield* DateTime.now;
          const seen = yield* Ref.get(workflowMemberStates);
          const transcriptDir = input.workflow.runHandles?.transcriptDir;

          for (const member of input.workflow.agents) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
            const previous = seen.get(memberKey);
            const stopRequestedAt = workflowStopRequestedAt.get(taskId);
            const status =
              (member.state === "queued" || member.state === "running") &&
              input.coordinator.task.status !== "running"
                ? input.coordinator.task.status
                : member.state === "queued"
                  ? "pending"
                  : member.state === "failed" &&
                      stopRequestedAt !== undefined &&
                      previous?.status !== "failed"
                    ? "cancelled"
                    : member.state;
            const settled = status !== "pending" && status !== "running";
            const prompt = member.prompt ?? member.label;
            const model = member.model ?? parentThread.modelSelection.model;
            const attempt = member.attempt ?? previous?.attempt ?? 1;
            const restarted = previous !== undefined && attempt > previous.attempt;
            const createdAt = previous?.createdAt ?? now;
            const startedAt =
              status === "pending"
                ? null
                : member.startedAt !== undefined
                  ? DateTime.makeUnsafe(member.startedAt)
                  : ((restarted ? null : previous?.startedAt) ??
                    (status === "running" ? now : null));
            const completedAt = settled
              ? ((restarted ? null : previous?.completedAt) ?? now)
              : null;
            const changed =
              restarted ||
              previous?.status !== status ||
              !Equal.equals(previous?.startedAt, startedAt) ||
              previous?.result !== member.result ||
              previous?.label !== member.label ||
              previous?.prompt !== prompt ||
              previous?.model !== model;
            const agentId = member.agentId;
            const readTranscript =
              settled &&
              transcriptDir !== undefined &&
              agentId !== undefined &&
              (input.coordinator.task.status === "running"
                ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
                : restarted || previous?.finalTranscriptRead !== true);
            if (!changed && !readTranscript) continue;

            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: memberKey,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: `${memberKey}:thread-root`,
            });
            const childThreadId = member.childThreadId;
            if (childThreadId === undefined) continue;

            if (
              previous === undefined ||
              previous.label !== member.label ||
              previous.model !== model
            ) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: makeSubagentChildThread({
                  parentThread,
                  childThreadId,
                  parentNodeId: nodeId,
                  activeProviderThreadId: null,
                  providerInstanceId: parentThread.providerInstanceId,
                  modelSelection: { instanceId: parentThread.providerInstanceId, model },
                  title: member.label,
                  now: createdAt,
                  createdBy: "agent",
                  creationSource: "provider",
                }),
              });
            }
            if (previous === undefined || previous.prompt !== prompt) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `${memberKey}:prompt`,
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                role: "user",
                text: prompt,
                ordinal: 100,
                now,
              });
            }
            if (restarted && !settled) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `${memberKey}:answer:200`,
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                role: "assistant",
                text: "Retry in progress.",
                ordinal: 200,
                now,
              });
            }

            const task = {
              id: nodeId,
              threadId: parentThread.id,
              runId: null,
              parentNodeId: input.coordinator.childRootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: parentThread.providerInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: memberKey,
                strength: "strong" as const,
              },
              prompt,
              title: member.label,
              model,
              status,
              result: member.result ?? null,
              startedAt,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;

            const nodeBase = {
              runId: null,
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            if (changed) {
              for (const node of [
                {
                  ...nodeBase,
                  id: nodeId,
                  threadId: parentThread.id,
                  parentNodeId: input.coordinator.childRootNodeId,
                  rootNodeId: input.coordinator.childRootNodeId,
                  kind: "subagent" as const,
                },
                {
                  ...nodeBase,
                  id: childRootNodeId,
                  threadId: childThreadId,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn" as const,
                },
              ]) {
                yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
              }
              yield* emitProviderEvent({
                type: "subagent.updated",
                driver: CLAUDE_PROVIDER,
                subagent: task,
              });
            }

            let transcriptAnswerDigest = restarted ? undefined : previous?.transcriptAnswerDigest;
            let transcript: ReadonlyArray<string> = [];
            if (settled) {
              // The member's own transcript, when the run left one: a missing or
              // unreadable file is expected (a run predating run-handle capture,
              // a member that never started) and falls back to the excerpt.
              transcript = readTranscript
                ? yield* readWorkflowAgentAnswers({
                    transcriptDir,
                    agentId,
                    ...(adapterOptions.environment.CLAUDE_CONFIG_DIR === undefined
                      ? {}
                      : {
                          configDir: path.resolve(
                            session.cwd,
                            adapterOptions.environment.CLAUDE_CONFIG_DIR,
                          ),
                        }),
                  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
                : [];
              const transcriptAnswer = transcript.length > 0 ? transcript.join("\n\n") : undefined;
              const answerDigest =
                transcriptAnswer === undefined
                  ? undefined
                  : yield* sha256Hex(crypto, transcriptAnswer);
              // A continuation may settle or resume this workflow during the read.
              if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
                return;
              const previousDigest = transcriptAnswerDigest;
              if (answerDigest !== undefined) transcriptAnswerDigest = answerDigest;
              const answer =
                transcriptAnswer ??
                (member.result !== undefined && changed && previousDigest === undefined
                  ? `Partial answer from workflow progress:\n\n${member.result}`
                  : attempt > 1 && changed && previousDigest === undefined
                    ? "No answer from this workflow attempt."
                    : undefined);
              if (
                answer !== undefined &&
                (transcriptAnswer === undefined || restarted || answerDigest !== previousDigest)
              ) {
                yield* emitSubagentConversationMessage({
                  nativeItemId: `${memberKey}:answer:200`,
                  threadId: childThreadId,
                  rootNodeId: childRootNodeId,
                  role: "assistant",
                  text: answer,
                  ordinal: 200,
                  now,
                });
              }
            }

            yield* Ref.update(workflowMemberStates, (current) =>
              new Map(current).set(memberKey, {
                status,
                attempt,
                result: member.result,
                label: member.label,
                prompt,
                model,
                transcriptAnswerDigest,
                transcriptReadAttempts:
                  (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) +
                  (readTranscript ? 1 : 0),
                finalTranscriptRead:
                  (!restarted && previous?.finalTranscriptRead === true) ||
                  (readTranscript &&
                    transcript.length > 0 &&
                    input.coordinator.task.status !== "running"),
                createdAt,
                startedAt,
                completedAt,
              }),
            );
          }
        });

        const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
          if (
            task === undefined ||
            task.completedAt === null ||
            (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
          )
            return;
          return { status: task.status, completedAt: task.completedAt, result: task.result };
        };

        const discardBufferedSubagentStarts = (
          nativeThreadId: string,
          taskId: string,
          outcome: SDKMessage,
        ) =>
          Ref.update(wakeBuffers, (current) => {
            const entry = current.get(nativeThreadId);
            if (entry === undefined) return current;
            const outcomeIndex = entry.messages.indexOf(outcome);
            const messages = entry.messages.filter(
              (buffered, index) =>
                !(
                  (outcomeIndex === -1 || index < outcomeIndex) &&
                  buffered.type === "system" &&
                  (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
                  buffered.task_id === taskId
                ),
            );
            return messages.length === entry.messages.length
              ? current
              : new Map(current).set(nativeThreadId, { ...entry, messages });
          });

        const emitSubagentRetry = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          retry: ActiveClaudeSubagentRetry,
          status: "running" | "completed" | "failed" | "interrupted",
        ) {
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              ...makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: retry.threadId,
                runId: null,
                nodeId: retry.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal: retry.ordinal,
                failure: retry.failure,
                retry: retry.retry,
                status,
                startedAt: retry.startedAt,
                updatedAt: yield* DateTime.now,
              }),
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: retry.nativeItemId,
              }),
              providerThreadId: null,
              providerTurnId: null,
            },
          });
        });

        const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly taskId: string;
          readonly toolUseId?: string;
          readonly prompt?: string;
          readonly title?: string;
          readonly model?: string;
          // The Agent call's effort and the subagent whose own Agent call
          // started this one; read only when this call registers the subagent.
          readonly effort?: string;
          readonly nativeType?: string;
          readonly owner?: ActiveClaudeSubagent;
          /** Null takes back what the card said. */
          readonly progress?: string | null;
          /** Raw SDK frame, folded into the coordinator's workflow snapshot. */
          readonly workflowFrame?: unknown;
          readonly workflowName?: string;
          readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
          readonly result?: string;
          readonly status: Extract<
            OrchestrationV2ExecutionNode["status"],
            "running" | "completed" | "failed" | "cancelled"
          >;
          readonly reopen?: boolean;
          /** The launching call returned while the child runs on (an async-launch ack). */
          readonly background?: boolean;
          readonly nativeOutcome?: Extract<
            SDKMessage,
            { readonly type: "system"; readonly subtype: "task_notification" }
          >;
          readonly onlyIfRunningInRun?: RunId | null;
        }) {
          // Only a start says whether it reopens: the subagent works again, or has ended now.
          if (input.reopen !== undefined || input.status !== "running")
            heldSubagentOutcomes.delete(input.taskId);
          // The session registry lets a wake-replay turn (fresh context maps)
          // hydrate a subagent that was created by an earlier, settled turn.
          const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
          // Turn-local aliases can lag behind idle updates and resumes. Always
          // fold into the session's latest title, model and lifecycle first.
          const existingSubagent =
            registeredSubagent ??
            (input.onlyIfRunningInRun !== undefined
              ? undefined
              : (input.context.subagentsByTaskId.get(input.taskId) ??
                (input.toolUseId === undefined
                  ? undefined
                  : input.context.subagentsByToolUseId.get(input.toolUseId))));
          if (existingSubagent === undefined && input.status !== "running") {
            return;
          }
          if (
            input.onlyIfRunningInRun !== undefined &&
            (existingSubagent?.task.status !== "running" ||
              existingSubagent.task.runId !== input.onlyIfRunningInRun)
          )
            return;
          // Status is monotone with one exception: task_started for a known
          // task id is an authoritative CLI lifecycle event (SendMessage to a
          // completed subagent resumes it and re-emits task_started with the
          // same id), so it may re-open a terminal entry. A late or
          // out-of-order task_progress must not.
          const isReopen =
            input.reopen === true &&
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running";
          if (
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running" &&
            !isReopen
          ) {
            return;
          }
          // A task_started under a tool call other than the current run's is
          // a resume: SendMessage re-emits task_started for the same task id
          // under its own tool_use_id, with the sent message as the prompt.
          const resumeToolUseId =
            input.reopen === true &&
            existingSubagent !== undefined &&
            input.toolUseId !== undefined &&
            input.toolUseId !== existingSubagent.runToolUseId &&
            input.prompt !== undefined
              ? input.toolUseId
              : null;
          const lifecycleChanged =
            existingSubagent === undefined ||
            existingSubagent.task.status !== input.status ||
            // A drain-replayed resume task_started finds the registry entry
            // already pre-opened to running by bufferWakeMessage while the
            // projection node still holds the old terminal status; re-emit
            // the node lifecycle for authoritative task_started updates.
            (input.reopen === true && input.status === "running");

          const now = yield* DateTime.now;
          // A forked skill and a stopped subagent report only their name. The result of one that
          // finished is what it wrote last.
          const report =
            input.result !== undefined && input.result === existingSubagent?.task.title
              ? input.status === "completed"
                ? (existingSubagent.lastAssistantText ?? undefined)
                : undefined
              : input.result;
          const result = report === undefined ? undefined : withoutClaudeMemoryMarks(report);
          const nativeItemId = `task:${input.taskId}`;
          const derivedIds = claudeSubagentIds(input.context, input.taskId);
          const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
          const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
          const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
          if (existingSubagent === undefined) {
            input.context.subagentNodesByTaskId.set(input.taskId, nodeId);
          }
          const turnItemOrdinal =
            existingSubagent?.turnItemOrdinal ??
            (yield* resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
          const openRetry =
            input.status === "running" ? undefined : subagentRetries.get(childThreadId);
          const progress = openRetry === undefined ? input.progress : (openRetry.progress ?? null);
          // A resumed subagent's previous final answer and progress no longer
          // represent its outcome; the next task_progress/task_notification
          // carry the new ones.
          const priorTask =
            existingSubagent === undefined
              ? undefined
              : isReopen
                ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
                    existingSubagent.task,
                  )
                : existingSubagent.task;
          // Workflow telemetry is cumulative: fold this frame into whatever the
          // coordinator already carried, so a usage-only frame cannot blank the
          // member roster the user is watching.
          const workflow = mergeClaudeWorkflowProgress({
            previous: priorTask?.workflow,
            ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
            ...(input.workflowRunHandles === undefined
              ? {}
              : { runHandles: input.workflowRunHandles }),
            message: input.workflowFrame,
          });
          const workflowWithThreads =
            workflow === undefined
              ? undefined
              : withWorkflowMemberThreadIds(workflow, childThreadId);
          const effort =
            existingSubagent === undefined
              ? (input.effort ??
                input.owner?.effort ??
                compileClaudeModelSelection(input.context.input.modelSelection).effort)
              : existingSubagent.effort;
          const model = input.model ?? priorTask?.model ?? null;
          const task = {
            ...(priorTask ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.owner?.task.runId ?? input.context.input.runId,
              parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: input.taskId,
                strength: "strong" as const,
              },
              prompt: input.prompt ?? "",
              title: input.title ?? null,
              model: input.model ?? null,
              result: null,
              startedAt: now,
            }),
            status: input.status,
            // A reopen replayed under a continuation run re-attributes the
            // subagent to that run. RunExecutionService routes parent-thread
            // events by runId, and only the resuming run's ingestion fiber is
            // guaranteed alive (the launch run's fiber stops once its child
            // subagents terminalize); attribution also enrolls the subagent
            // in the resuming run's active-child tracking so its fiber
            // outlives settle until the resumed task completes.
            ...(input.reopen === true &&
            input.status === "running" &&
            existingSubagent !== undefined
              ? { runId: input.context.input.runId }
              : {}),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            title: text(input.title) ?? priorTask?.title ?? null,
            model,
            // What the subagent runs with, unless it was recovered after a
            // restart. The parent's other options belong to the parent's session.
            ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
              ? {
                  modelSelection: claudeSubagentModelSelection(
                    subagentModelCatalog,
                    input.context.input.modelSelection.instanceId,
                    model || input.context.input.modelSelection.model,
                    effort,
                  ),
                }
              : {}),
            ...(input.nativeType === undefined ? {} : { nativeType: input.nativeType }),
            ...(progress === undefined ? {} : { progress: progress ?? undefined }),
            ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
            ...(result === undefined ? {} : { result }),
            ...(isReopen ? { startedAt: now } : {}),
            completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const subagent = {
            task,
            foreground:
              input.background === true || isReopen || resumeToolUseId !== null
                ? false
                : (existingSubagent?.foreground ?? input.toolUseId !== undefined),
            confirmedOutcome:
              input.nativeOutcome !== undefined
                ? confirmedSubagentOutcome(task)
                : isReopen
                  ? undefined
                  : existingSubagent?.confirmedOutcome,
            rootNodeId:
              existingSubagent?.rootNodeId ??
              input.owner?.rootNodeId ??
              input.context.input.rootNodeId,
            childThreadId,
            childRootNodeId,
            turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
            turnItemOrdinal,
            providerTurnId:
              existingSubagent === undefined || input.reopen === true
                ? input.context.providerTurnId
                : existingSubagent.providerTurnId,
            runToolUseId:
              existingSubagent === undefined
                ? (input.toolUseId ?? null)
                : (resumeToolUseId ?? existingSubagent.runToolUseId),
            childThread: existingSubagent?.childThread ?? null,
            effort,
            nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
            // A new execution (including an idle resume pre-opened by the wake
            // buffer) cannot reuse its earlier execution's assistant result.
            resultItemOrdinal:
              input.reopen === true ? null : (existingSubagent?.resultItemOrdinal ?? null),
            resultNativeItemId: existingSubagent?.resultNativeItemId ?? null,
            lastAssistantText:
              input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
            lastAssistantMessageId:
              input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
          } satisfies ActiveClaudeSubagent;
          // The same terminal protection, applied atomically: a concurrent
          // fiber (live stream vs continuation drain) may have terminalized
          // the registry entry after this update's lookup read it. A resume
          // re-open (task_started) bypasses it only when the registered entry
          // is still the terminal generation the lookup resolved; if a
          // concurrent fiber installed a newer terminal entry meanwhile, the
          // re-open must not clobber its result.
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const registered = current.get(input.taskId);
            if (
              (input.onlyIfRunningInRun !== undefined &&
                (registered?.task.status !== "running" ||
                  registered.task.runId !== input.onlyIfRunningInRun)) ||
              (registered !== undefined &&
                registered.task.status !== "running" &&
                input.status === "running" &&
                !(isReopen && registered === existingSubagent))
            ) {
              return [false, current] as const;
            }
            return [true, new Map(current).set(input.taskId, subagent)] as const;
          });
          if (!accepted) return;
          if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
          // A call the subagent left open never returns once it ends. It ends
          // first, while the run that owns the child thread still takes its
          // events.
          if (existingSubagent !== undefined && input.status !== "running") {
            const openCalls = [...subagentToolCalls.values()].filter(
              (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
            );
            yield* endToolCalls({
              context: input.context,
              toolCalls: openCalls,
              status: input.status === "cancelled" ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
            });
            for (const toolCall of openCalls) {
              subagentToolCalls.delete(keyOfToolCall(toolCall));
              rememberClosedToolCall(toolCall, true);
            }
            if (openRetry !== undefined) {
              subagentRetries.delete(childThreadId);
              yield* emitSubagentRetry(
                input.context,
                openRetry,
                input.status === "cancelled" ? "interrupted" : input.status,
              );
            }
          }
          input.context.subagentsByTaskId.set(input.taskId, subagent);
          if (input.toolUseId !== undefined) {
            input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
            const toolUseId = input.toolUseId;
            yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
              current.get(toolUseId) === input.taskId
                ? current
                : new Map(current).set(toolUseId, input.taskId),
            );
          }

          if (subagent.childThread === null) {
            const childThread = makeSubagentChildThread({
              parentThread: input.context.input.appThread,
              childThreadId,
              parentNodeId: nodeId,
              activeProviderThreadId: null,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              modelSelection: task.modelSelection ?? input.context.input.modelSelection,
              title: subagentThreadTitle({
                parentTitle: input.context.input.appThread.title,
                prompt: task.prompt,
                title:
                  workflowWithThreads === undefined
                    ? task.title
                    : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
                ordinal: input.context.subagentsByTaskId.size,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            if (existingSubagent === undefined) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: childThread,
                ...(task.runId === null ? {} : { runId: task.runId }),
              });
            }
            subagent.childThread = childThread;
          }

          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: nodeId,
                // Parenting stays with the launch run's root node (or the
                // owning subagent) even on wake-replay; runId follows
                // task.runId, which a reopen re-attributes to the resuming run
                // (see task construction).
                threadId: task.threadId,
                runId: task.runId,
                parentNodeId: task.parentNodeId,
                rootNodeId: subagent.rootNodeId,
                kind: "subagent",
                status: input.status,
                countsForRun: false,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: subagent.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: input.taskId,
                  strength: "strong",
                },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          // Ahead of the child thread's records: the run a resume attributes
          // the subagent to adopts its child thread from this event.
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: childRootNodeId,
                threadId: childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: childRootNodeId,
                kind: "root_turn",
                status: input.status,
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          // Each run opens with its own prompt in the child thread: the launch
          // task, then every message that resumes the subagent.
          const promptNativeItemId =
            existingSubagent === undefined
              ? `${nativeItemId}:prompt`
              : resumeToolUseId === null
                ? null
                : `${nativeItemId}:prompt:${resumeToolUseId}`;
          if (promptNativeItemId !== null) {
            yield* emitSubagentConversationMessage({
              nativeItemId: promptNativeItemId,
              senderThreadId: input.context.input.threadId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "user",
              text: task.prompt,
              ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
              now,
            });
          }
          if (workflowWithThreads !== undefined) {
            yield* projectClaudeWorkflowMembers({
              coordinator: subagent,
              workflow: workflowWithThreads,
            });
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
          }
          // A completed subagent's result is normally its final assistant
          // message, which is already in the child thread when its text was
          // routed there. Failures and cancellations always get the message.
          // It goes ahead of the subagent's row: once the last row of a run that
          // was only waiting for its subagents ends, nothing after it is read.
          const resultAlreadyShown =
            input.status === "completed" &&
            result !== undefined &&
            normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
              normalizeClaudeResultText(result);
          if (
            result !== undefined &&
            result.trim().length > 0 &&
            input.status !== "running" &&
            !resultAlreadyShown
          ) {
            // Each run ends in its own row, so a resume keeps the earlier result. A run that a
            // queued message started names the same call as the run before it.
            const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
            const runResultItemId = `${nativeItemId}:result:${subagent.runToolUseId ?? ""}`;
            const resultNativeItemId =
              subagent.resultItemOrdinal !== null
                ? (subagent.resultNativeItemId ?? runResultItemId)
                : subagent.resultNativeItemId?.startsWith(runResultItemId)
                  ? `${runResultItemId}:${resultItemOrdinal}`
                  : runResultItemId;
            subagent.resultNativeItemId = resultNativeItemId;
            subagent.resultItemOrdinal = resultItemOrdinal;
            yield* emitSubagentConversationMessage({
              nativeItemId: resultNativeItemId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "assistant",
              text: result,
              ordinal: resultItemOrdinal,
              now,
            });
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: task.threadId,
              runId: task.runId,
              nodeId: task.id,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status: task.status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: task.updatedAt,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              ...(subagent.foreground && task.status === "running"
                ? { foreground: true as const }
                : {}),
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId: task.childThreadId,
              prompt: task.prompt,
              ...(task.progress === undefined ? {} : { progress: task.progress }),
              result: task.result,
            },
          });

          if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
            const outcome = subagentStopOutcomes.get(input.taskId);
            if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
          }
        });

        /**
         * Applies the end Claude reported for a subagent. It reports `completed` also when the
         * subagent only pauses to wait on its own background work, and resumes it under the
         * same task id once that ends. So that end is held until it is clear none will come.
         */
        const applySubagentOutcome = Effect.fnUntraced(function* (
          input: Parameters<typeof updateClaudeSubagentNode>[0] & {
            readonly nativeOutcome: Extract<
              SDKMessage,
              { readonly type: "system"; readonly subtype: "task_notification" }
            >;
          },
        ) {
          const waits =
            input.nativeOutcome.status === "completed" &&
            [...(yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()].some((roster) =>
              [...roster.values()].some((task) => task.parentTaskId === input.taskId),
            );
          if (!waits) return yield* updateClaudeSubagentNode(input);
          heldSubagentOutcomes.set(input.taskId, input.nativeOutcome);
          yield* Effect.sleep(CLAUDE_SUBAGENT_RESUME_GRACE).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                heldSubagentOutcomes.get(input.taskId) === input.nativeOutcome
                  ? updateClaudeSubagentNode(input)
                  : Effect.void,
              ),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly kind: "todo_list" | "proposed_plan";
          readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
          readonly markdown?: string;
        }) {
          const updatedAt = yield* DateTime.now;
          const planKey = `${input.kind}:${input.nativeItemId}`;
          const planId =
            input.context.planIds.get(planKey) ??
            (yield* idAllocator.allocate.plan({
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              driver: CLAUDE_PROVIDER,
            }));
          input.context.planIds.set(planKey, planId);
          // Reusing a native tool id in a later turn must not overwrite the earlier plan row.
          const projectionNativeItemId = `${input.kind}:${planId}`;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: projectionNativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const ordinal = yield* resolveItemOrdinal(input.context, projectionNativeItemId);
          const steps = [...(input.steps ?? [])];
          const todoStatus = steps.every((step) => step.status === "completed")
            ? "completed"
            : "active";
          const plan: OrchestrationV2PlanArtifact =
            input.kind === "todo_list"
              ? {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "todo_list",
                  status: todoStatus,
                  steps,
                }
              : {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "proposed_plan",
                  status: "active",
                  markdown: input.markdown ?? "",
                };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId: input.context.input.rootNodeId,
            rootNodeId: input.context.input.rootNodeId,
            kind: input.kind === "todo_list" ? "todo_list" : "plan",
            status: "completed",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
          };
          const common = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: projectionNativeItemId,
            }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem =
            input.kind === "todo_list"
              ? { ...common, type: "todo_list", planId, steps }
              : {
                  ...common,
                  type: "proposed_plan",
                  planId,
                  markdown: input.markdown ?? "",
                  streaming: false,
                };
          const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
          const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
          yield* Effect.all(
            [
              ...(previousPlan === undefined ||
              previousPlan.id === plan.id ||
              previousPlan.status === "completed"
                ? []
                : [
                    emitProviderEvent({
                      type: "plan.updated" as const,
                      driver: CLAUDE_PROVIDER,
                      plan: { ...previousPlan, status: "superseded" as const },
                    }),
                  ]),
              emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node }),
              emitProviderEvent({ type: "plan.updated", driver: CLAUDE_PROVIDER, plan }),
              emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem }),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(latestPlanByKind, (current) => {
            const updated = new Map(current);
            updated.set(latestPlanKey, plan);
            return updated;
          });
        });

        // Resolves the subagent that owns a parent_tool_use_id. The session
        // registry is authoritative: every update replaces the subagent
        // object, and per-turn tool-use aliases can lag behind (updates
        // without a toolUseId) or be empty (a turn other than the one that
        // launched the subagent). Mutations must land on the current object.
        const subagentByToolUseId = (context: ActiveClaudeTurnContext, toolUseId: string) => {
          const taskId = Ref.getUnsafe(sessionSubagentTaskIdsByToolUseId).get(toolUseId);
          const registered =
            taskId === undefined ? undefined : Ref.getUnsafe(sessionSubagentsByTaskId).get(taskId);
          if (registered !== undefined) return registered;
          // A forked skill the user started has no tool call: its frames name the command.
          return toolUseId.startsWith("forked-command-")
            ? [...context.subagentsByTaskId.values()].findLast(
                (subagent) =>
                  subagent.task.title === `/${toolUseId.slice("forked-command-".length)}`,
              )
            : context.subagentsByToolUseId.get(toolUseId);
        };
        const resolveSubagentByToolUseId = (context: ActiveClaudeTurnContext, toolUseId: string) =>
          Effect.sync(() => subagentByToolUseId(context, toolUseId));

        /**
         * Claude says when a subagent it waits for gets no answer from its model, and again when
         * the subagent goes on. Until then its card and its own chat say what it waits for.
         */
        const followSubagentRetry = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          if (message.type !== "tool_progress" && message.type !== "assistant") return;
          const attempt = message.type === "tool_progress" ? message.subagent_retry : undefined;
          if (attempt === undefined && subagentRetries.size === 0) return;
          if (message.parent_tool_use_id === null) return;
          const subagent = yield* resolveSubagentByToolUseId(context, message.parent_tool_use_id);
          const taskId = subagent?.task.nativeTaskRef?.nativeId;
          // A workflow's card stands for many agents; one that waits does not speak for them.
          if (subagent?.task.status !== "running" || subagent.task.workflow || taskId == null)
            return;
          const previous = subagentRetries.get(subagent.childThreadId);
          if (attempt === undefined) {
            if (
              previous === undefined ||
              // Claude's own error text is no answer. Claude also reports the retries as over
              // when the last one failed.
              (message.type === "tool_progress"
                ? message.heartbeat === true ||
                  previous.retry.attempt >= (previous.retry.maxAttempts ?? Infinity)
                : message.error !== undefined || message.message.model === "<synthetic>")
            )
              return;
            subagentRetries.delete(subagent.childThreadId);
            yield* emitSubagentRetry(context, previous, "completed");
            yield* updateClaudeSubagentNode({
              context,
              taskId,
              progress: previous.progress ?? null,
              status: "running",
            });
            return;
          }
          const ordinal = previous?.ordinal ?? ++subagent.nextChildItemOrdinal;
          const retry: ActiveClaudeSubagentRetry = {
            taskId,
            threadId: subagent.childThreadId,
            rootNodeId: subagent.childRootNodeId,
            nativeItemId: `task:${taskId}:retry:${ordinal}`,
            ordinal,
            startedAt: previous?.startedAt ?? (yield* DateTime.now),
            retry: {
              attempt: Math.max(1, Math.trunc(attempt.attempt)),
              maxAttempts: Math.max(1, Math.trunc(attempt.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(attempt.retry_delay_ms)),
            },
            failure: providerFailureFromApiRetry({
              error: attempt.error_category,
              error_status: attempt.error_status,
            }),
            progress: previous === undefined ? subagent.task.progress : previous.progress,
          };
          subagentRetries.set(subagent.childThreadId, retry);
          yield* emitSubagentRetry(context, retry, "running");
          yield* updateClaudeSubagentNode({
            context,
            taskId,
            progress: providerRetryProgress(retry.failure, retry.retry),
            status: "running",
          });
        });

        const toolCallKeyFor = (
          context: ActiveClaudeTurnContext,
          nativeItemId: string,
          parentToolUseId: string | null,
        ) =>
          toolCallKey(
            parentToolUseId === null
              ? undefined
              : subagentByToolUseId(context, parentToolUseId)?.childThreadId,
            nativeItemId,
          );
        /** The open call with this id: of the chat `parentToolUseId` leads to, or of any. */
        const findToolCall = (
          context: ActiveClaudeTurnContext,
          nativeItemId: string,
          parentToolUseId?: string | null,
        ) => {
          const root = context.toolCalls.get(nativeItemId);
          if (parentToolUseId === undefined)
            return (
              root ??
              [...subagentToolCalls.values()].find((call) => call.nativeItemId === nativeItemId)
            );
          if (parentToolUseId === null) return root;
          return (
            subagentToolCalls.get(toolCallKeyFor(context, nativeItemId, parentToolUseId)) ??
            // Its call can come before Claude says which subagent it is.
            (root?.parentToolUseId === null ? undefined : root)
          );
        };
        // Only a subagent's calls have no run: they belong to its child thread.
        const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
          toolCall.runId === null ? subagentToolCalls : context.toolCalls;

        const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
          readonly frameId?: string | undefined;
          readonly itemKey?: string | undefined;
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly parentToolUseId: string | null;
          readonly presentation?: ClaudeToolPresentation | undefined;
        }) {
          const existing = findToolCall(input.context, input.nativeItemId, input.parentToolUseId);
          if (existing !== undefined) {
            // The permission callback can start a call before its assistant
            // frame arrives with the tool's display name and icon.
            if (input.presentation === undefined || existing.presentation !== undefined) {
              return existing;
            }
            const presented = { ...existing, presentation: input.presentation };
            toolCallsFor(input.context, presented).set(keyOfToolCall(presented), presented);
            const updatedAt = yield* DateTime.now;
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                nativeItemId: presented.nativeItemId,
                itemKey: presented.itemKey,
                toolName: presented.toolName,
                classification: presented.classification,
                toolInput: presented.input,
                threadId: presented.threadId,
                runId: presented.runId,
                providerTurnId: presented.providerTurnId,
                rootNodeId: presented.rootNodeId,
                parentNodeId: presented.parentNodeId,
                ordinal: presented.ordinal,
                output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
                status: "running",
                startedAt: presented.startedAt,
                updatedAt,
                presentation: input.presentation,
              }),
            );
            return presented;
          }
          const startedAt = yield* DateTime.now;
          const classification = classifyClaudeNativeTool(input.toolName);
          const subagent =
            input.parentToolUseId === null
              ? undefined
              : yield* resolveSubagentByToolUseId(input.context, input.parentToolUseId);
          const threadId = subagent?.childThreadId ?? input.context.input.threadId;
          const runId = subagent === undefined ? input.context.input.runId : null;
          const providerTurnId = subagent === undefined ? input.context.providerTurnId : null;
          const rootNodeId = subagent?.childRootNodeId ?? input.context.input.rootNodeId;
          const parentNodeId = rootNodeId;
          // A tool_use_id links a result to an open call, but another message can reuse it.
          // An approval can open the call before its assistant frame reaches us.
          const itemKey =
            input.itemKey ??
            (input.frameId
              ? `${threadId}:${input.frameId}:tool:${input.nativeItemId}`
              : subagent !== undefined
                ? `${subagent.childThreadId}:tool:${subagent.nextChildItemOrdinal + 1}:${input.nativeItemId}`
                : `${input.context.input.attemptId}:tool:${input.context.itemOrdinals.size}:${input.nativeItemId}`);
          const ordinal =
            subagent === undefined
              ? yield* resolveItemOrdinal(input.context, itemKey)
              : ++subagent.nextChildItemOrdinal;
          const toolCall: ActiveClaudeToolCall = {
            itemKey,
            nativeItemId: input.nativeItemId,
            parentToolUseId: input.parentToolUseId,
            toolName: input.toolName,
            classification,
            input: input.toolInput,
            threadId,
            runId,
            providerTurnId,
            rootNodeId,
            parentNodeId,
            ordinal,
            startedAt,
            ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
          };
          const callKey = keyOfToolCall(toolCall);
          earlySubagentRequests.delete(callKey);
          toolCallsFor(input.context, toolCall).set(callKey, toolCall);
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context: input.context,
              itemKey,
              nativeItemId: input.nativeItemId,
              toolName: input.toolName,
              classification,
              toolInput: input.toolInput,
              threadId,
              runId,
              providerTurnId,
              rootNodeId,
              parentNodeId,
              ordinal,
              output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
              status: "running",
              startedAt,
              updatedAt: startedAt,
              presentation: input.presentation,
            }),
          );
          return toolCall;
        });

        const buildApprovalRequestArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly parentToolUseId?: string | null;
          readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
          readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
          readonly prompt?: string;
          readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CLAUDE_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Provider thread ${input.context.input.providerThread.id} is missing a provider session id.`,
            });
          }
          const matchedToolCall = findToolCall(
            input.context,
            input.nativeItemId,
            input.parentToolUseId,
          );
          const ordinal = yield* resolveItemOrdinal(
            input.context,
            `${matchedToolCall?.itemKey ?? input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeRequestId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId:
              input.parentNodeId ??
              idAllocator.derive.nodeFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: matchedToolCall?.itemKey ?? input.nativeItemId,
              }),
            rootNodeId: input.context.input.rootNodeId,
            kind: input.questions === undefined ? "approval_request" : "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: input.context.providerTurnId,
            nativeRequestRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            ...(input.questions === undefined
              ? {
                  type: "approval_request" as const,
                  requestId,
                  requestKind: input.requestKind as ProviderRequestKind,
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                }
              : {
                  type: "user_input_request" as const,
                  requestId,
                  questions: [...input.questions],
                }),
          };
          return { node, request, turnItem };
        });

        const ensureReasoningBlock = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          itemId: string,
        ) {
          if (!context.reasoning.blocks.has(itemId)) {
            context.reasoning.blocks.set(itemId, {
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(context, itemId),
              text: "",
            });
          }
        });
        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          emitFirst: "text",
          flushIntervalMs: 50,
          emit: Effect.fnUntraced(function* (update) {
            const context = yield* Ref.get(activeTurn);
            if (context === null || context.nativeTurnId !== update.turnId) return;
            const block = context.reasoning.blocks.get(update.itemId);
            if (block === undefined || update.text.length === 0) return;
            block.text = update.text;
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId: update.itemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: update.itemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: block.ordinal,
                type: "reasoning",
                title: "Thinking",
                text: update.text,
                streaming: !update.completed,
                status: update.completed ? "completed" : "running",
                startedAt: block.startedAt,
                completedAt: update.completed ? now : null,
                updatedAt: now,
              },
            });
          }),
        });

        const textDeltas = yield* makeProviderTextDeltaCoalescer({
          emitFirst: "text",
          flushIntervalMs: 50,
          emit: Effect.fnUntraced(function* (update) {
            const context = Ref.getUnsafe(activeTurn);
            const writing = context?.assistant.writing;
            if (
              update.completed ||
              context === null ||
              context.nativeTurnId !== update.turnId ||
              writing?.itemId !== update.itemId
            )
              return;
            const { turnItem } = buildAssistantArtifacts({
              idAllocator,
              turnInput: context.input,
              providerTurnId: context.providerTurnId,
              nativeItemId: writing.itemId,
              text: update.text,
              ordinal: writing.ordinal,
              startedAt: writing.startedAt,
              completedAt: yield* DateTime.now,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: { ...turnItem, status: "running", completedAt: null, streaming: true },
            });
          }),
        });

        // Ends open calls whose results will never arrive.
        const endToolCalls = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
        }) {
          for (const toolCall of input.toolCalls) {
            yield* stopTaskOutputTail(toolCall.nativeItemId);
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                itemKey: toolCall.itemKey,
                nativeItemId: toolCall.nativeItemId,
                toolName: toolCall.toolName,
                classification: toolCall.classification,
                toolInput: toolCall.input,
                threadId: toolCall.threadId,
                runId: toolCall.runId,
                rootNodeId: toolCall.rootNodeId,
                parentNodeId: toolCall.parentNodeId,
                ordinal: toolCall.ordinal,
                // Only a turn that ended on its own lost a result. A call the user stopped
                // was cut short on purpose and says nothing.
                output:
                  input.status !== "failed"
                    ? NO_CLAUDE_NATIVE_TOOL_OUTPUT
                    : {
                        type: "content_block",
                        value:
                          toolCall.classification.itemType === "command_execution"
                            ? "The command's result was lost because the provider stopped reporting it."
                            : "The tool's result was lost because the provider stopped reporting it.",
                      },
                status: input.status,
                startedAt: toolCall.startedAt,
                updatedAt: input.completedAt,
                presentation: toolCall.presentation,
              }),
            );
          }
        });
        // Ends the calls a subagent kept open past the root's last turn, once
        // the CLI process that ran them is gone.
        const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
          nativeThreadId: string,
          status: "interrupted" | "failed",
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined || subagentToolCalls.size === 0) {
            return;
          }
          yield* endToolCalls({
            context: settled,
            toolCalls: [...subagentToolCalls.values()],
            status,
            completedAt: yield* DateTime.now,
          });
          for (const toolCall of subagentToolCalls.values()) rememberClosedToolCall(toolCall);
          subagentToolCalls.clear();
        });

        const emitSteerStatus = (
          context: ActiveClaudeTurnContext,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled" | "declined",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status: status === "declined" ? "completed" : status,
            ...(status === "declined" ? { unconfirmed: true } : {}),
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
          if (context.heldResult === undefined) return;
          context.steeredSegmentUsage.push(context.heldResult.usage);
          delete context.heldResult;
        };

        const finishHeldResult = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          if (
            context.pendingSteers.size !== 0 ||
            context.heldResult === undefined ||
            (yield* Ref.get(activeTurn)) !== context
          )
            return;
          yield* finalizeActiveTurn({
            context,
            status: "completed",
            completedAt: yield* DateTime.now,
            result: context.heldResult,
          });
        });
        const markSteersAccepted = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          // Completed alone is not proof of acceptance: Claude also completes
          // prompts it never started.
          const lifecycle = claudePromptLifecycle(message);
          const accepted =
            lifecycle === null
              ? claudeEchoedPromptUuids(message)
              : lifecycle.state === "started"
                ? [lifecycle.uuid]
                : [];
          for (const uuid of accepted) {
            const steer = context.pendingSteers.get(uuid);
            if (steer === undefined) continue;
            context.pendingSteers.delete(uuid);
            absorbHeldResult(context);
            // Result echoes arrive after the answer, too late to move the prompt.
            yield* emitSteerStatus(
              context,
              steer.messageId,
              "completed",
              message.type !== "result",
            );
          }
          if (
            lifecycle === null ||
            !["cancelled", "discarded", "refused"].includes(lifecycle.state)
          )
            return;
          const dropped = context.pendingSteers.get(lifecycle.uuid);
          if (!dropped) return;
          // Leave its item pending. The orchestrator will send it with the original files.
          context.pendingSteers.delete(lifecycle.uuid);
          dropped.pdfReservation.drop();
          if (dropped.pdfReservation.delivered && dropped.pdfReservation.bytes > 0) {
            yield* persistAttachmentBudget(context.nativeThreadId);
          }
          yield* finishHeldResult(context);
        });

        // An unexpected exit can leave a new chat unsaved, or outlive the deletion of an old one.
        // Recheck on the next resume, without holding up the turn that just ended.
        let conversationToRecheck: string | undefined;
        // The CLI writes its session file before the conversation begins. A process
        // that ended in between leaves an id the CLI refuses both as new ("already
        // in use") and as resumed, so the next turn needs a fresh conversation.
        const markUnbegunConversation = ({ nativeThreadId }: ClaudeLiveQueryContext) => {
          if (!openedNativeThreads.has(nativeThreadId))
            missingConversation.set(input.threadId, currentNativeSessionId(nativeThreadId));
        };
        const finalizeActiveTurn = Effect.fnUntraced(function* (requested: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly promptDropped?: boolean;
          readonly threadDisposition?: "reusable" | "broken";
          readonly result?: SDKResultMessage;
        }) {
          // A turn stopped for a stalled provider settles as failed with that failure.
          const stalledFailure = requested.context.stalledFailure;
          const input =
            requested.status === "interrupted" && stalledFailure !== undefined
              ? { ...requested, status: "failed" as const, failure: stalledFailure }
              : requested;
          // Stop can close the SDK stream after Claude absorbed the steer into the
          // conversation but before its result echoes the uuid. Resume keeps that input.
          if (requested.status === "interrupted" && input.context.pendingSteers.size > 0) {
            const recorded = yield* recordedSteersAtStop(input.context.nativeThreadId);
            for (const uuid of recorded) {
              const steer = input.context.pendingSteers.get(uuid);
              if (steer === undefined) continue;
              input.context.pendingSteers.delete(uuid);
              yield* emitSteerStatus(input.context, steer.messageId, "completed");
            }
          }
          const currentQuery = yield* Ref.get(queryContext);
          if (
            input.status === "failed" &&
            currentQuery?.lastTurn === input.context &&
            (input.promptDropped || input.context.pendingSteers.size > 0)
          ) {
            // Retire the old queue before recovery can offer a dropped prompt
            // or unread steer again.
            currentQuery.stopping = true;
            markUnbegunConversation(currentQuery);
            yield* Ref.update(queryContext, (current) =>
              current === currentQuery ? null : current,
            );
            yield* currentQuery.query.close.pipe(Effect.ignore);
            yield* settleSubagentsAfterQueryExit(
              currentQuery,
              input.context,
              false,
              yield* Ref.get(sessionSubagentsByTaskId),
              (yield* Ref.get(wakeBuffers)).get(currentQuery.nativeThreadId)?.messages,
            );
          }
          for (const {
            messageId,
            liveQuery,
            pdfReservation,
          } of input.context.pendingSteers.values()) {
            // A failed turn or a lost process leaves unread items for recovery.
            if (
              input.status === "failed" ||
              (input.status !== "interrupted" && currentQuery !== liveQuery)
            ) {
              pdfReservation.drop();
              if (pdfReservation.delivered && pdfReservation.bytes > 0)
                yield* persistAttachmentBudget(input.context.nativeThreadId);
              continue;
            }

            yield* emitSteerStatus(
              input.context,
              messageId,
              input.status === "completed" ? "completed" : "cancelled",
            );
          }
          input.context.pendingSteers.clear();
          // A successful result can carry the full text when the final block snapshot was lost.
          const { fallbackText } = input.context.assistant;
          const completedWriting = yield* endWriting(
            input.context,
            input.status === "completed" ? "completed" : "interrupted",
            input.status === "completed" && fallbackText ? fallbackText : undefined,
          );
          if (completedWriting !== undefined) input.context.assistant.fallbackText = "";
          yield* reasoningDeltas.flushTurn(input.context.nativeTurnId);
          // A compaction its turn outlived must not spin forever: a turn that
          // completed finished it without a boundary; any other end stopped it.
          const pendingCompaction = input.context.compaction;
          if (pendingCompaction !== null) {
            input.context.compaction = null;
            yield* emitClaudeCompactionItem({
              context: input.context,
              nativeItemId: pendingCompaction.nativeItemId,
              status:
                input.status === "completed"
                  ? "completed"
                  : input.status === "failed"
                    ? "failed"
                    : "interrupted",
              startedAt: pendingCompaction.startedAt,
            });
          }
          if (input.status !== "completed") {
            // The run stops following its subagents once its root turn fails or is
            // interrupted, so a workflow it follows is stopped rather than left
            // running where Lineage can no longer see or stop it.
            const liveQuery = yield* Ref.get(queryContext);
            for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
              if (
                subagent.task.workflow === undefined ||
                subagent.task.status !== "running" ||
                subagent.task.runId !== input.context.input.runId
              )
                continue;
              if (liveQuery !== null && !liveQuery.stopping) {
                // Best effort and off the terminal path: an unanswered stop must
                // not keep the turn from ending.
                yield* liveQuery.query
                  .stopTask(taskId)
                  .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
              }
              yield* updateClaudeSubagentNode({
                context: input.context,
                taskId,
                status: input.status === "failed" ? "failed" : "cancelled",
                onlyIfRunningInRun: input.context.input.runId,
              });
            }
          }
          // A subagent still running in the background keeps its open calls:
          // their results arrive after this turn. One left by an earlier CLI
          // process is gone and never reports them.
          const liveQuery = yield* Ref.get(queryContext);
          // Agents outlive a turn that fails while its process stays open. A
          // stalled turn asked to be interrupted: its process is being closed.
          const agentsContinue =
            requested.status === "failed" &&
            input.threadDisposition !== "broken" &&
            liveQuery !== null &&
            !liveQuery.stopping &&
            liveQuery.lastTurn === input.context;
          const runningChildThreadIds = new Set(
            [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
              subagent.task.status === "running" &&
              (input.status === "completed" ||
                agentsContinue ||
                (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
              liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
                ? [subagent.childThreadId]
                : [],
            ),
          );
          const endingSubagentCalls = [...subagentToolCalls.values()].filter(
            (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
          );
          yield* endToolCalls({
            context: input.context,
            toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
            // A stopped turn cuts its open tools short; only a turn that
            // ended on its own leaves them failed.
            status: input.status === "completed" ? "failed" : input.status,
            completedAt: input.completedAt,
          });
          for (const toolCall of input.context.toolCalls.values()) rememberClosedToolCall(toolCall);
          input.context.toolCalls.clear();
          for (const toolCall of endingSubagentCalls) {
            subagentToolCalls.delete(keyOfToolCall(toolCall));
            rememberClosedToolCall(toolCall);
          }
          for (const [childThreadId, retry] of subagentRetries) {
            if (runningChildThreadIds.has(childThreadId)) continue;
            subagentRetries.delete(childThreadId);
            yield* emitSubagentRetry(
              input.context,
              retry,
              input.status === "interrupted" || input.status === "cancelled"
                ? "interrupted"
                : "failed",
            );
            // The run ends the card itself, with whatever it said last.
            yield* updateClaudeSubagentNode({
              context: input.context,
              taskId: retry.taskId,
              progress: retry.progress ?? null,
              status: "running",
            });
          }

          const {
            fallbackText: finalFallbackText,
            replies,
            retractedSinceLastReply,
          } = input.context.assistant;
          if ((replies.size === 0 || retractedSinceLastReply) && finalFallbackText.length > 0) {
            const ordinal = yield* resolveItemOrdinal(
              input.context,
              input.context.assistant.fallbackNativeItemId,
            );
            const artifacts = buildAssistantArtifacts({
              idAllocator,
              turnInput: input.context.input,
              providerTurnId: input.context.providerTurnId,
              nativeItemId: input.context.assistant.fallbackNativeItemId,
              text: finalFallbackText,
              ordinal,
              startedAt: input.context.startedAt,
              completedAt: input.completedAt,
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "message.updated",
                  driver: CLAUDE_PROVIDER,
                  message: artifacts.message,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
          }

          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(input.context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(input.context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry !== undefined) yield* Fiber.interrupt(providerRetry.expiryWatch);
          if (providerRetry !== undefined && input.status !== "failed") {
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: input.context.input.threadId,
                runId: input.context.input.runId,
                nodeId: input.context.input.rootNodeId,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                itemOrdinal: providerRetry.itemOrdinal,
                failure: providerRetry.failure,
                retry: providerRetry.retry,
                status: input.status,
                startedAt: providerRetry.startedAt,
                updatedAt: input.completedAt,
              }),
            });
          }

          const threadDisposition = input.threadDisposition ?? "reusable";
          const terminalEvent: ProviderAdapter.ProviderAdapterV2Event =
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.providerTurnId}`,
                  ),
                  status: input.status,
                  failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                  ...(providerRetry === undefined
                    ? {}
                    : {
                        retry: providerRetry.retry,
                        retryStartedAt: providerRetry.startedAt,
                      }),
                  threadDisposition,
                  ...(agentsContinue && runningChildThreadIds.size > 0
                    ? { childTurnsContinue: true as const }
                    : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  threadDisposition,
                  ...(input.status === "completed" &&
                  isEmptyHandbackWake(input.context, input.result)
                    ? { emptyWakeMessageId: input.context.input.message.messageId }
                    : {}),
                  // Give the child's own wake the normal continuation grace.
                  // An empty native roster must not pin the process indefinitely.
                  ...(input.status === "completed" && input.context.pendingCommandWake
                    ? { continuationExpected: true as const }
                    : {}),
                };
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: {
                  ...providerTurnPayload({
                    context: input.context,
                    status: input.status,
                    completedAt: input.completedAt,
                  }),
                  ...(input.promptDropped ? { promptDropped: true } : {}),
                  turnTokenUsage: normalizeClaudeTurnTokenUsage(
                    input.result,
                    input.context.subagentsByTaskId.size > 0 ||
                      input.context.subagentsByToolUseId.size > 0,
                    input.status,
                    input.context.steeredSegmentUsage,
                  ),
                },
              }),
              // Surface this native thread's roster before the root turn
              // terminals so writeFinalRunEvents preserves it. An interrupted
              // turn, or one whose process ended, drops only this thread's
              // roster so sibling native threads keep their Waiting state. A
              // turn that failed on a live process leaves its commands running,
              // and Claude lists them again only when the list changes.
              Effect.gen(function* () {
                const nativeThreadId = input.context.nativeThreadId;
                if (input.status !== "completed" && !agentsContinue) {
                  yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
                  yield* clearNativeThreadTaskIdSet(
                    wakeEligibleBackgroundTasksByNativeThread,
                    nativeThreadId,
                  );
                  yield* clearNativeThreadTaskIdSet(
                    opaqueBackgroundTaskReplayTombstonesByNativeThread,
                    nativeThreadId,
                  );
                }
                const roster = rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                // Claude keeps a prompt it started, also when a Stop came before its answer.
                const clearConversationHead =
                  (input.status === "completed" ||
                    (input.status === "interrupted" &&
                      input.context.promptStarted &&
                      input.promptDropped !== true) ||
                    input.context.hasRootAssistantMessage) &&
                  input.context.input.providerThread.nativeConversationHeadRef !== null;
                // While a goal is set, Claude ends a turn on its own only after the
                // goal's Stop hook passes. It defers that check while background
                // work runs, and a hook that stops the turn reports another reason.
                // SDK mode does not report an evaluator timeout or an impossible
                // verdict, so those still read as complete.
                const goal = goalsByNativeThread.get(nativeThreadId);
                const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
                const terminalReason = input.result?.terminal_reason;
                if (
                  goal?.status === "active" &&
                  goalChecked &&
                  input.status === "completed" &&
                  (terminalReason === undefined || terminalReason === "completed") &&
                  // Claude Code checks its goal while a backgrounded MCP call is still going.
                  [...roster.values()].every((task) => task.kind === "background_task")
                ) {
                  goalsByNativeThread.set(nativeThreadId, {
                    objective: goal.objective,
                    status: "complete",
                    ...(goal.checks === undefined ? {} : { checks: goal.checks }),
                  });
                }
                const providerThread: OrchestrationV2ProviderThread = {
                  ...input.context.input.providerThread,
                  providerSessionId: session.id,
                  ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
                  ...(goalsByNativeThread.has(nativeThreadId)
                    ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
                    : {}),
                  firstRunOrdinal:
                    input.context.input.providerThread.firstRunOrdinal ??
                    input.context.input.runOrdinal,
                  lastRunOrdinal: input.context.input.runOrdinal,
                  pendingBackgroundTasks: claudePendingBackgroundTasksFromRoster(roster),
                  status: input.status === "completed" ? "active" : "idle",
                  updatedAt: input.completedAt,
                };
                yield* rememberProviderThread(providerThread);
                yield* emitProviderEvent({
                  type: "provider_thread.updated" as const,
                  driver: CLAUDE_PROVIDER,
                  providerThread,
                });
              }),
              emitProviderEvent(terminalEvent),
            ],
            { concurrency: 1 },
          );
          yield* clearUnansweredRequestTimer(input.context);
          // A failed later turn does not end an earlier turn's native agents.
          // Keep a routing context for their idle progress and own outcomes,
          // set before the turn is let go so nothing of theirs falls in between.
          if (
            input.status === "completed" ||
            (input.status === "failed" &&
              threadDisposition === "reusable" &&
              liveQuery?.lastTurn === input.context &&
              runningChildThreadIds.size > 0)
          ) {
            settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
          } else {
            settledTurnByNativeThread.delete(input.context.nativeThreadId);
          }
          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* Deferred.succeed(input.context.compactionPrepareClosed, undefined);
          if (
            input.status === "completed" &&
            latestModelRequest !== undefined &&
            warmBlockedReason === null
          ) {
            yield* keepWarm?.finished(latestModelRequest) ?? Effect.void;
          }
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(input.context.providerTurnId);
            return next;
          });
        });

        const openingHookFailures: Array<string> = [];
        const emitClaudeNotice = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nativeItemId: string,
          text: string,
          sessionScoped = false,
        ) {
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            ...(sessionScoped ? { sessionScoped: true as const } : {}),
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "strong",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: text,
              message: text,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });

        const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly uuid?: string;
          readonly text: string;
          readonly startedAt?: DateTime.Utc;
          readonly status?: "completed" | "interrupted" | "cancelled";
        }) {
          if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
            return;
          }
          // A retried stream can start again at the same message and block index.
          if (input.status !== "cancelled")
            input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
          const now = yield* DateTime.now;
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const artifacts = buildAssistantArtifacts({
            idAllocator,
            turnInput: input.context.input,
            providerTurnId: input.context.providerTurnId,
            nativeItemId: input.nativeItemId,
            text: input.text,
            ordinal,
            startedAt: input.startedAt ?? now,
            completedAt: now,
          });
          const status = input.status ?? "completed";
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: { ...artifacts.node, status },
          });
          if (status !== "cancelled") {
            input.context.assistant.replies.set(input.uuid ?? input.nativeItemId, artifacts);
            input.context.assistant.retractedSinceLastReply = false;
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CLAUDE_PROVIDER,
              message: artifacts.message,
            });
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: { ...artifacts.turnItem, status },
          });
          return artifacts;
        });

        /** Ends the text block being written: with its finished text, or with what came of it. */
        const endWriting = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          status: "completed" | "interrupted" | "cancelled",
          finalText?: string,
          uuid?: string,
        ) {
          const writing = context.assistant.writing;
          if (writing === null) return;
          const written = yield* textDeltas.complete({
            turnId: context.nativeTurnId,
            itemId: writing.itemId,
          });
          context.assistant.writing = null;
          const text = status === "cancelled" ? "" : (finalText ?? written);
          // Nothing was shown of a block that ended before its first piece.
          if (text === "" && written === "") return;
          return yield* emitAssistantTextArtifacts({
            context,
            nativeItemId: writing.itemId,
            ...(uuid === undefined ? {} : { uuid }),
            text,
            startedAt: writing.startedAt,
            status,
          });
        });

        /** Empties the replies Claude dropped, the way a stream that broke off is emptied. */
        const withdrawReplies = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          uuids: ReadonlyArray<unknown>,
        ) {
          const { replies } = context.assistant;
          for (const uuid of uuids) {
            if (typeof uuid !== "string") continue;
            const reply = replies.get(uuid);
            if (reply === undefined) continue;
            replies.delete(uuid);
            context.assistant.retractedSinceLastReply = true;
            if (context.assistant.lastReply === reply) context.assistant.lastReply = undefined;
            const updatedAt = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: { ...reply.node, status: "cancelled" },
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver: CLAUDE_PROVIDER,
              message: { ...reply.message, text: "", updatedAt },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: { ...reply.turnItem, text: "", status: "cancelled", updatedAt },
            });
          }
        });

        /** The end Claude had already reported for a subagent when its process exited. */
        const subagentOutcomeAtQueryExit = (
          taskId: string,
          buffered: ReadonlyArray<SDKMessage> | undefined,
        ) => {
          const latestLifecycle = buffered?.findLast(
            (
              message,
            ): message is Extract<
              SDKMessage,
              { readonly subtype: "task_started" | "task_notification" }
            > =>
              message.type === "system" &&
              (message.subtype === "task_started" || message.subtype === "task_notification") &&
              message.task_id === taskId,
          );
          // A later start resumes the same task and invalidates its older outcome.
          return latestLifecycle === undefined
            ? heldSubagentOutcomes.get(taskId)
            : latestLifecycle.subtype === "task_notification"
              ? latestLifecycle
              : undefined;
        };

        const settleSubagentsAfterQueryExit = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
          context: ActiveClaudeTurnContext,
          interrupted: boolean,
          subagents: ReadonlyMap<string, ActiveClaudeSubagent>,
          buffered: ReadonlyArray<SDKMessage> | undefined,
        ) {
          // Apply buffered outcomes before Stop can discard their wake buffer.
          // A child can outlive its launching turn but ends with the process.
          for (const [taskId, subagent] of subagents) {
            if (
              subagent.task.status !== "running" ||
              closedQuery.subagentsFromEarlierProcesses.has(subagent)
            )
              continue;
            const completion = subagentOutcomeAtQueryExit(taskId, buffered);
            yield* updateClaudeSubagentNode({
              context,
              taskId,
              status: completion
                ? claudeTaskOutcome(completion.status)
                : interrupted
                  ? "cancelled"
                  : "failed",
              ...(completion === undefined
                ? {}
                : { workflowFrame: completion, result: claudeTaskReport(completion) }),
              onlyIfRunningInRun: subagent.task.runId,
            });
          }
        });

        const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
          cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
        ) {
          markUnbegunConversation(closedQuery);
          const current = yield* Ref.get(activeTurn);
          // A replacement may use the same native thread. Finalize only this query's own turn.
          const context = closedQuery.lastTurn;
          if (context === null) return;
          const interrupted =
            closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
          const subagents = yield* Ref.get(sessionSubagentsByTaskId);
          const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
          if (current === context) {
            yield* finalizeActiveTurn({
              context,
              promptDropped:
                (context.promptUuid !== null && !context.promptQueued) ||
                !openedNativeThreads.has(closedQuery.nativeThreadId),
              status: interrupted ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
              ...(interrupted
                ? {}
                : {
                    failure: makeProviderFailure({
                      // The SDK reports an exit with code 0 as a stream that simply ends.
                      ...(cause === undefined
                        ? { message: "Claude exited unexpectedly." }
                        : { cause: Cause.squash(cause) }),
                      class: "transport_error",
                    }),
                  }),
            });
          } else {
            const backgrounded = yield* Ref.get(backgroundedSubagentTaskIds);
            yield* resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
              exitedUnexpectedly: !interrupted,
              lostSubagents: [...subagents].flatMap(([taskId, subagent]) =>
                subagent.task.status === "running" &&
                backgrounded.has(taskId) &&
                !closedQuery.subagentsFromEarlierProcesses.has(subagent) &&
                subagentOutcomeAtQueryExit(taskId, buffered) === undefined
                  ? [
                      {
                        taskId,
                        kind: "subagent" as const,
                        ...(subagent.task.title ? { description: subagent.task.title } : {}),
                      },
                    ]
                  : [],
              ),
            });
          }
          yield* settleSubagentsAfterQueryExit(
            closedQuery,
            context,
            interrupted,
            subagents,
            buffered,
          );
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(context.providerTurnId);
            return next;
          });
          if (cause !== undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
              providerSessionId: input.providerSessionId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              cause,
            });
          }
        });

        /**
         * Refreshes a background workflow coordinator's entity between turns.
         * Deliberately narrow: only a registered coordinator that this frame
         * carries a snapshot for is touched, and only `subagent.updated` is
         * emitted, because node and turn-item ids need a turn context this path
         * does not have. Status is left alone — `task_notification` owns the
         * lifecycle, and it has its own turn-aware path.
         * These updates only reach the projection while the launching run is still
         * ingesting, which holds because a running coordinator keeps that run open.
         */
        const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
          if (message.type !== "system" || message.subtype !== "task_progress") return;
          if (!hasClaudeWorkflowSnapshot(message)) return;
          const taskId = message.task_id;
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.workflow === undefined ||
            registered.task.status !== "running"
          )
            return;
          const workflow = mergeClaudeWorkflowProgress({
            previous: registered.task.workflow,
            message,
          });
          if (workflow === undefined) return;
          const now = yield* DateTime.now;
          const progress = text(message.description);
          const workflowWithThreads = withWorkflowMemberThreadIds(
            workflow,
            registered.childThreadId,
          );
          const task = {
            ...registered.task,
            ...(progress === undefined ? {} : { progress }),
            workflow: workflowWithThreads,
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const coordinator = { ...registered, task };
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const latest = current.get(taskId);
            if (latest !== registered || latest.task.status !== "running") {
              return [false, current] as const;
            }
            return [true, new Map(current).set(taskId, coordinator)] as const;
          });
          if (!accepted) return;
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          yield* projectClaudeWorkflowMembers({
            coordinator,
            workflow: workflowWithThreads,
          });
        });

        /**
         * Claude does not say when a monitor's output or a timer began a turn. Null when what
         * still runs leaves more than one of the two as the cause.
         */
        const unreportedWakeNotification = Effect.fnUntraced(function* (nativeThreadId: string) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const monitors = [...roster.values()].filter((task) => task.kind === "monitor");
          const timers = (yield* Ref.get(queryContext))?.sessionCronStarts().size ?? 0;
          if (monitors.length > 0 === timers > 0) return null;
          if (timers > 0)
            return {
              source: { kind: "background_task" as const },
              outcome: "updated" as const,
              summary: "Scheduled wake-up",
            };
          return backgroundWorkNotification([
            {
              kind: "monitor",
              label: monitors.length === 1 ? monitors[0]!.description : undefined,
              outcome: "updated",
            },
          ]);
        });

        const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
          readonly nativeThreadId: string;
          readonly message: SDKMessage;
        }) {
          // Overview has no background work whose output could own an idle frame.
          if (isOverviewThreadId(input.threadId)) return;
          const message = wakeInput.message;
          const isNotification =
            message.type === "system" && message.subtype === "task_notification";
          // Only notifications for tracked tasks count as wake evidence: a
          // wake-eligible local_bash task (eligibility set, not the Waiting
          // roster), or a session-registered subagent that is still running
          // (Agent with run_in_background settling after the root turn). A
          // stray notification for an unknown task is dropped as before
          // instead of triggering a spurious continuation.
          const isPendingTaskNotification =
            isNotification &&
            (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
              wakeInput.nativeThreadId,
              message.task_id,
            ));
          const bufferedMessages =
            (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
          // A nested subagent's end goes to the subagent that started it, not
          // the root. It is buffered so the next drain completes its card, but
          // it is not a wake.
          const isNestedSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            (yield* isNestedSubagentTask(message.task_id));
          const isPendingSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            !isNestedSubagentNotification &&
            ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status ===
              "running" ||
              bufferedMessages.some(
                (entry) =>
                  entry.type === "system" &&
                  entry.subtype === "task_started" &&
                  entry.task_id === message.task_id,
              ));
          // A subagent launched while the root is idle (inside a native wake
          // turn) must reach the continuation drain with its task_started, or
          // its frames have no registered owner and are held indefinitely.
          const isNewSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message);
          // A task_started for a session-registered subagent that races past
          // settle is a resume (SendMessage to a completed subagent re-emits
          // task_started with the same task id). Re-open the registry entry
          // so the resumed run pins idle and its eventual notification counts
          // as wake evidence again, and buffer the frame so the continuation
          // drain re-opens the projection row; it does not itself offer a
          // continuation.
          const isKnownSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
          if (
            isKnownSubagentTaskStarted &&
            message.type === "system" &&
            message.subtype === "task_started"
          ) {
            heldSubagentOutcomes.delete(message.task_id);
            const now = yield* DateTime.now;
            yield* Ref.update(sessionSubagentsByTaskId, (current) => {
              const registered = current.get(message.task_id);
              if (registered === undefined || registered.task.status === "running") {
                return current;
              }
              resumedSubagentStarts.add(message);
              const { progress: _staleProgress, ...priorTask } = registered.task;
              return new Map(current).set(message.task_id, {
                ...registered,
                confirmedOutcome: undefined,
                task: {
                  ...priorTask,
                  status: "running",
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              });
            });
          }
          // Rate-limit frames park with the wake output so the drain can
          // replay them to the turn that was still starting when they
          // arrived; the offer gate below keeps them from requesting a
          // continuation on their own.
          const isWakeTurnStart = isClaudeTurnStartMessage(message);
          const isWakeEvidence =
            isPendingTaskNotification ||
            isPendingSubagentNotification ||
            isNestedSubagentNotification ||
            isKnownSubagentTaskStarted ||
            isNewSubagentTaskStarted ||
            isWakeTurnStart ||
            message.type === "assistant" ||
            message.type === "user" ||
            message.type === "result" ||
            message.type === "rate_limit_event";
          if (!isWakeEvidence) {
            return;
          }
          const notificationSummary =
            isNotification && typeof message.summary === "string" && message.summary.length > 0
              ? claudeTaskReport(message)
              : null;
          if (isPendingTaskNotification) {
            yield* recordWakeReport(
              wakeInput.nativeThreadId,
              message.task_id,
              yield* opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
            );
          } else if (isPendingSubagentNotification) {
            const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
            const started = bufferedMessages.find(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            );
            yield* recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
              kind: "subagent",
              label:
                registered?.task.title ??
                (started?.type === "system" && started.subtype === "task_started"
                  ? started.description
                  : undefined),
              outcome: claudeTaskOutcome(message.status),
              childThreadId: registered?.childThreadId,
            });
          }
          yield* Ref.update(wakeBuffers, (current) => {
            const existing = current.get(wakeInput.nativeThreadId);
            const updated = new Map(current);
            updated.set(wakeInput.nativeThreadId, {
              startedAtMs: existing?.startedAtMs ?? clock.currentTimeMillisUnsafe(),
              messages: [...(existing?.messages ?? []), message],
              detail: notificationSummary ?? existing?.detail ?? null,
              // A wake that starts after an absorbed one gets its own result.
              absorbed: existing?.absorbed === true && !isWakeTurnStart,
            });
            return updated;
          });
          // First idle opaque notification: consume wake eligibility so a
          // duplicate cannot re-buffer, and leave a short-lived replay
          // tombstone for continuation-drain classification.
          if (isPendingTaskNotification) {
            yield* consumeWakeEligibilityForBufferedNotification(
              wakeInput.nativeThreadId,
              message.task_id,
            );
          }
          // A terminal task notification can clear the Waiting roster without
          // Claude dequeuing it into a native model turn. Buffer it for replay,
          // but do not open an opaque-task continuation until the turn's `init`,
          // or native user, assistant, or result output, proves that Claude
          // actually began the wake turn. `init` comes first, so the thread
          // shows working while Claude thinks instead of looking finished.
          // Subagent notifications retain their existing immediate offer
          // because their projected lifecycle owns the continuation. Only
          // root frames prove it: a background subagent keeps streaming its
          // own frames while the root is idle.
          const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
          const hasBufferedNotification =
            buffered?.messages.some(
              (entry) => entry.type === "system" && entry.subtype === "task_notification",
            ) ?? false;
          const isNativeOpaqueWakeFrame =
            hasBufferedNotification &&
            (message.type === "assistant" || message.type === "user") &&
            parentToolUseIdFromSdkMessage(message) === null;
          if (
            !isPendingSubagentNotification &&
            !isNativeOpaqueWakeFrame &&
            !isWakeTurnStart &&
            message.type !== "result"
          ) {
            return;
          }
          const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(wakeInput.nativeThreadId);
          if (route === undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
              providerSessionId: input.providerSessionId,
              nativeThreadId: wakeInput.nativeThreadId,
            });
            return;
          }
          const nativeThreadId = wakeInput.nativeThreadId;
          const latch = Symbol(nativeThreadId);
          const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
            if (current.has(nativeThreadId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.set(nativeThreadId, latch);
            return [true, updated] as const;
          });
          if (!shouldOffer) {
            return;
          }
          const detail =
            (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.detail ?? null;
          const reports = yield* takeWakeReports(wakeInput.nativeThreadId);
          const notification =
            backgroundWorkNotification(
              [...(reports?.values() ?? [])].map((entry) => entry.report),
            ) ?? (yield* unreportedWakeNotification(wakeInput.nativeThreadId));
          if (
            isWakeTurnStart &&
            notification === null &&
            Ref.getUnsafe(queryContext)?.lastTurn?.receivedHandback
          )
            handbackWakeStarts.add(message);
          yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver: CLAUDE_PROVIDER,
            detail,
            ...(notification === null ? {} : { notification }),
            // A failed dispatch never attaches the wake turn, so it releases the latch here. A process
            // reset can clear and re-latch the thread; a stale failure must not release the newer wake.
            clearIfCurrent: () =>
              Ref.update(requestedContinuations, (current) => {
                if (current.get(nativeThreadId) !== latch) {
                  return current;
                }
                const updated = new Map(current);
                updated.delete(nativeThreadId);
                return updated;
              }),
          });
        });

        const applyBackgroundTaskRosterMessage = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly message: SDKMessage;
          readonly activeContext: ActiveClaudeTurnContext | null;
        }) {
          const message = input.message;
          let rosterChanged = false;

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            const roster = Reflect.get(message, "tasks");
            if (!Array.isArray(roster)) {
              return false;
            }
            const nextTasks: OrchestrationV2PendingBackgroundTask[] = [];
            const listedTaskIds = new Set(
              roster.flatMap((entry) => {
                const taskId =
                  entry !== null && typeof entry === "object"
                    ? Reflect.get(entry, "task_id")
                    : undefined;
                return typeof taskId === "string" ? [taskId] : [];
              }),
            );
            const monitorTasks = yield* endClaudeMonitorTasks(
              (taskId, task) =>
                task.nativeThreadId === input.nativeThreadId && !listedTaskIds.has(taskId),
            );
            for (const entry of roster) {
              const task = parseClaudeBackgroundTaskEntry(entry, monitorTasks);
              if (task !== null) {
                nextTasks.push(task);
              }
            }
            yield* replacePendingBackgroundTasks(input.nativeThreadId, nextTasks);
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_started") {
            // Incremental fallback when background_tasks_changed is absent.
            // Subagent tasks project as subagent turn items; only non-subagent
            // background work (e.g. local_bash) lives on the provider-thread roster.
            // A foreground task blocks its tool call (a subagent's own Bash
            // steps included), so it is not background work; one moved to
            // the background later arrives in background_tasks_changed.
            if (!isClaudeNonSubagentTask(message) || message.is_backgrounded === false) {
              return false;
            }
            yield* upsertPendingBackgroundTask(
              input.nativeThreadId,
              claudePendingBackgroundTask({
                taskId: message.task_id,
                taskType: claudeTaskTypeFromSdkMessage(message),
                parentTaskId: Reflect.get(message, "parent_task_id"),
                startedByMonitor: yield* isClaudeMonitorTask({
                  nativeThreadId: input.nativeThreadId,
                  taskId: message.task_id,
                  toolUseId: message.tool_use_id,
                }),
                description:
                  typeof message.description === "string" ? message.description : undefined,
              }),
            );
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_notification") {
            yield* endClaudeMonitorTasks((taskId) => taskId === message.task_id);
            const removed = yield* clearPendingBackgroundTask(
              input.nativeThreadId,
              message.task_id,
            );
            // Waiting roster clears on the notification edge. Wake eligibility
            // is consumed when the first idle notification is buffered; clear
            // here too for same-turn active notifications that never entered
            // the idle buffer path. Replay tombstones are not cleared here.
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              input.nativeThreadId,
              message.task_id,
            );
            rosterChanged = removed;
          }

          if (!rosterChanged) {
            return false;
          }

          const baseThread =
            input.activeContext?.input.providerThread ??
            (yield* Ref.get(lastProviderThreadByNativeThread)).get(input.nativeThreadId);
          if (baseThread === undefined) {
            return true;
          }

          // Between turns, never resurrect active status from a late empty
          // roster update. During an active turn, preserve the thread status.
          const status =
            input.activeContext === null
              ? ("idle" as const)
              : baseThread.status === "idle"
                ? ("active" as const)
                : baseThread.status;
          yield* emitProviderThreadRoster({
            nativeThreadId: input.nativeThreadId,
            providerThread: baseThread,
            status,
          });
          return true;
        });

        const bufferedSubagentStarts = (nativeThreadId: string) =>
          Effect.map(Ref.get(wakeBuffers), (buffers) =>
            (buffers.get(nativeThreadId)?.messages ?? []).filter(isClaudeSubagentStart),
          );

        // A subagent's task_started still in the wake buffer registers or
        // re-opens it only when a continuation drains it, and only that run
        // stores the work that follows. So that subagent's own frames, and
        // the result of the Agent call that launched it, wait behind it.
        const followsSubagentStart = Effect.fnUntraced(function* (
          starts: ReadonlyArray<ClaudeSubagentStart>,
          message: SDKMessage,
        ) {
          if (starts.length === 0) return false;
          const parentToolUseId = parentToolUseIdFromSdkMessage(message);
          const taskId =
            message.type === "system" && "task_id" in message
              ? message.task_id
              : parentToolUseId === null
                ? undefined
                : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
          const returned = claudeReturnedToolUseIds(message);
          return starts.some(
            (start) =>
              start.task_id === taskId ||
              (start.tool_use_id !== undefined &&
                (start.tool_use_id === parentToolUseId || returned.includes(start.tool_use_id))),
          );
        });

        /**
         * Whether a frame that arrives during a prompt's turn is work of a wake that still waits
         * for its own run. Without that wake's calls, the turn would show a nameless subagent, or
         * the wake's run a command without its result.
         */
        const belongsToWaitingWake = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          const buffered = (yield* Ref.get(wakeBuffers)).get(context.nativeThreadId)?.messages;
          if (buffered === undefined || isClaudeProviderContinuationTurn(context.input)) {
            return false;
          }
          const callIds = claudeReturnedToolUseIds(message).concat(
            isClaudeSubagentStart(message) ? claudeFrameToolUseIds(message) : [],
          );
          if (callIds.some((id) => findToolCall(context, id) !== undefined)) return false;
          if (
            buffered.some((entry) =>
              claudeToolUseBlocksFromAssistantMessage(entry).some((call) =>
                callIds.includes(call.id),
              ),
            )
          )
            return true;
          // A subagent that is already known has its card, whichever turn it works in.
          const known = yield* Ref.get(sessionSubagentsByTaskId);
          return yield* followsSubagentStart(
            buffered.filter(isClaudeSubagentStart).filter((start) => !known.has(start.task_id)),
            message,
          );
        });

        // A background subagent keeps working after the root turn settles. Its
        // own frames and progress reach its thread and card at once, through
        // the turn that settled last; root output and wake evidence still wait
        // in the wake buffer for a continuation run.
        const settledTurnForSubagentFrame = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined) {
            return null;
          }
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            claudeTaskTypeFromSdkMessage(message) !== CLAUDE_WORKFLOW_TASK_TYPE
          ) {
            const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
            const launch =
              message.tool_use_id === undefined
                ? undefined
                : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
            // An Agent call already seen on a running child's stream belongs
            // to that launch, even while the root is idle. Buffering its start
            // would let a later turn's progress invent an untitled task first.
            if (registered === undefined && launch?.context !== undefined) return launch.context;
            if (
              registered?.task.status === "running" &&
              message.tool_use_id === registered.runToolUseId
            )
              return settled;
          }
          // The result of a call already shown as its row only ends that row,
          // so it never waits.
          const userResults = claudeToolResultBlocksFromUserMessage(message);
          if (
            message.type === "user" &&
            userResults.length > 0 &&
            userResults.length === message.message.content.length &&
            userResults.every(
              (toolResult) =>
                findToolCall(
                  settled,
                  toolResult.tool_use_id,
                  parentToolUseIdFromSdkMessage(message),
                ) !== undefined,
            )
          ) {
            return settled;
          }
          const bufferedStarts = yield* bufferedSubagentStarts(nativeThreadId);
          if (yield* followsSubagentStart(bufferedStarts, message)) {
            return null;
          }
          const parentToolUseId = parentToolUseIdFromSdkMessage(message);
          const taskId =
            message.type === "system" && message.subtype === "task_progress"
              ? message.task_id
              : parentToolUseId === null
                ? undefined
                : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
          // A frame whose owner is named later, by progress, waits in the hold
          // used during a turn, keyed by that owner, so its later frames queue
          // behind it there and are released in order.
          if (taskId === undefined) {
            return parentToolUseId === null ? null : settled;
          }
          // Without the launching call's id, any result may be its launch.
          if (
            claudeReturnedToolUseIds(message).length > 0 &&
            bufferedStarts.some((start) => start.tool_use_id === undefined)
          ) {
            return null;
          }
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          return subagent?.task.status === "running" ? settled : null;
        });

        /** Publishes the turn's rate when this frame ended a reply, not with the next one's usage. */
        const meterFrame = (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
          next: Effect.Effect<void> = Effect.void,
        ) =>
          Effect.clockWith((clock) => {
            const ended = meterClaudeGenerationFrame(
              context.generation,
              message,
              (message === streamedFrame
                ? streamedFrameArrivedAt
                : claudeFrameArrivals.get(message)) ??
                DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()),
            );
            const generation = ended ? generationSnapshot(context.generation.meter) : undefined;
            if (generation === undefined) return next;
            return Effect.andThen(
              emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                providerTurn: {
                  id: context.providerTurnId,
                  providerThreadId: context.input.providerThread.id,
                  nodeId: context.input.rootNodeId,
                  runAttemptId: context.input.attemptId,
                  nativeTurnRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: context.nativeTurnId,
                    strength: "strong",
                  },
                  ordinal: context.providerTurnOrdinal,
                  status: "running",
                  startedAt: context.startedAt,
                  completedAt: null,
                  generation,
                },
              }),
              next,
            );
          });

        type StreamEvent = Extract<SDKMessage, { type: "stream_event" }>["event"];
        const appendStreamedDelta = (
          context: ActiveClaudeTurnContext,
          event: Extract<StreamEvent, { type: "content_block_delta" }>,
        ) => {
          const turnId = context.nativeTurnId;
          if (event.delta.type === "text_delta") {
            const writing = context.assistant.writing;
            return writing?.blockIndex === event.index
              ? textDeltas.append({ turnId, itemId: writing.itemId, delta: event.delta.text })
              : Effect.void;
          }
          if (event.delta.type !== "thinking_delta") return Effect.void;
          const itemId = context.reasoning.streamBlocks.get(event.index);
          return itemId === undefined
            ? Effect.void
            : reasoningDeltas.append({ turnId, itemId, delta: event.delta.thinking });
        };

        /** Ends the thinking of a request that broke off. The next one thinks in rows of its own. */
        const endBrokenThinking = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          const { streamBlocks } = context.reasoning;
          for (const itemId of streamBlocks.values()) {
            yield* reasoningDeltas.complete({
              turnId: context.nativeTurnId,
              itemId,
              emitEmpty: false,
            });
          }
          streamBlocks.clear();
        });

        /** One streamed part of the root agent's own reply. */
        const handleRootStreamEvent = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          event: StreamEvent,
        ) {
          const reasoning = context.reasoning;
          if (event.type === "message_start") {
            // A request that broke off is sent again and writes its text anew.
            yield* endWriting(context, "cancelled");
            yield* endBrokenThinking(context);
            reasoning.messageId = event.message.id;
            const usage: ClaudeMessageUsage = event.message.usage ?? {};
            context.streamUsage = {
              messageId: event.message.id,
              model: event.message.model,
              usage,
            };
            yield* emitContextUsage(context, usage);
          } else if (event.type === "message_delta") {
            const usage: typeof event.usage | null | undefined = event.usage;
            const stream = context.streamUsage;
            if (stream?.usage && usage != null) {
              stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
              yield* emitContextUsage(context, stream.usage);
            }
          } else if (
            event.type === "content_block_start" &&
            event.content_block.type === "thinking" &&
            reasoning.messageId !== null
          ) {
            const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
            reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
            const itemId = `${reasoning.messageId}:thinking:${index}`;
            reasoning.streamBlocks.set(event.index, itemId);
            yield* ensureReasoningBlock(context, itemId);
            yield* reasoningDeltas.append({
              turnId: context.nativeTurnId,
              itemId,
              delta: event.content_block.thinking,
            });
          } else if (
            event.type === "content_block_start" &&
            event.content_block.type === "text" &&
            reasoning.messageId !== null
          ) {
            yield* endWriting(context, "cancelled");
            const itemId = `${reasoning.messageId}:text:${event.index}`;
            context.assistant.writing = {
              messageId: reasoning.messageId,
              blockIndex: event.index,
              itemId,
              ordinal: yield* resolveItemOrdinal(context, itemId),
              startedAt: yield* DateTime.now,
            };
            yield* textDeltas.append({
              turnId: context.nativeTurnId,
              itemId,
              delta: event.content_block.text,
            });
          } else if (event.type === "content_block_delta") {
            yield* appendStreamedDelta(context, event);
          } else if (event.type === "content_block_stop") {
            const itemId = reasoning.streamBlocks.get(event.index);
            if (itemId !== undefined) {
              yield* reasoningDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                emitEmpty: false,
              });
              reasoning.streamBlocks.delete(event.index);
            }
          }
        });

        interface SdkMessageFrame {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
          // A held subagent frame replayed after its owner registered. Its
          // turn-level assistant bookkeeping already ran when it arrived.
          readonly replayed?: boolean;
        }
        const handleSdkMessageFrame = (input: SdkMessageFrame) => {
          const { message } = input;
          if (
            message.type !== "stream_event" ||
            message.parent_tool_use_id ||
            message.event.type === "message_start"
          )
            return handleAnySdkMessageFrame(input);
          // Of all that follows, a streamed word of the running turn needs only these two steps.
          return Effect.suspend(() => {
            const context = Ref.getUnsafe(activeTurn);
            if (
              context === null ||
              context.unansweredRequestFiber !== undefined ||
              Ref.getUnsafe(queryContext)?.query !== input.query
            )
              return handleAnySdkMessageFrame(input);
            const { event } = message;
            const handled =
              event.type === "content_block_delta"
                ? appendStreamedDelta(context, event)
                : handleRootStreamEvent(context, event);
            if (input.replayed === true) return handled;
            context.unansweredRequestSince = undefined;
            return meterFrame(context, message, handled);
          });
        };
        const handleAnySdkMessageFrame = Effect.fnUntraced(function* (input: SdkMessageFrame) {
          rememberStreamedFrame(input.message);
          const liveQuery = Ref.getUnsafe(queryContext);
          if (liveQuery?.query !== input.query) {
            return;
          }

          const message = input.message;
          // About a side question, never the turn.
          if (message.type === "system" && message.subtype === "control_request_progress") {
            if (message.status === "api_retry" && sideQuestionRetry !== undefined) {
              yield* sideQuestionRetry({
                attempt: Math.max(1, Math.trunc(message.attempt ?? 1)),
                maxAttempts: Math.max(1, Math.trunc(message.max_retries ?? 1)),
              });
            }
            return;
          }
          const active = Ref.getUnsafe(activeTurn);
          if (active !== null && input.replayed !== true) {
            // The API answering again is recovery; a long text or tool input block emits nothing else.
            if (message.type === "stream_event" && message.event.type === "message_start") {
              yield* completeProviderRetry(active, yield* DateTime.now);
            }
            const lifecycle = claudePromptLifecycle(message);
            if (
              (message.type === "system" &&
                message.subtype === "status" &&
                message.status === "requesting") ||
              (lifecycle?.state === "started" && lifecycle.uuid === active.promptUuid)
            ) {
              yield* clearUnansweredRequestTimer(active);
              const since = yield* DateTime.now;
              active.unansweredRequestSince = since;
              active.unansweredRequestFiber = yield* sleepWhileAwake(PROVIDER_RETRY_BUDGET_MS).pipe(
                Effect.andThen(failUnansweredRequest(active, since)),
                Effect.forkIn(sessionScope),
              );
            } else if (
              // Background tasks from earlier turns keep streaming while the root request hangs.
              // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
              Reflect.get(message, "parent_tool_use_id") == null &&
              !(
                message.type === "system" &&
                message.subtype.startsWith("task_") &&
                !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
              )
            ) {
              // Every frame gets here, and nearly always no timer runs.
              if (active.unansweredRequestFiber === undefined) {
                active.unansweredRequestSince = undefined;
              } else {
                yield* clearUnansweredRequestTimer(active);
              }
            }
          }
          if (message.type === "assistant") {
            if (message.error === "billing_error" || message.error === "rate_limit") {
              warmAccountLimits.set(
                "assistant",
                message.error === "billing_error" ? "out_of_credit" : "rate_limited",
              );
              warmBlockedReason = warmAccountLimits.values().next().value ?? null;
              yield* stopWarmSessions;
            } else if (
              message.error === undefined &&
              message.parent_tool_use_id === null &&
              message.message.model !== "<synthetic>"
            ) {
              warmAccountLimits.delete("assistant");
              warmBlockedReason = warmAccountLimits.values().next().value ?? null;
            }
          }
          // Before any routing: a Monitor started during an idle wake turn
          // reports its task before the drain replays the tool call.
          if (message.type === "assistant" || message.type === "user") {
            yield* trackClaudeMonitorCalls(message);
          }
          // Before routing too: the wake gate reads it while the root is idle.
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            (message.spawn_depth ?? 1) > 1
          ) {
            yield* Ref.update(nestedSubagentTaskIds, (current) =>
              current.has(message.task_id) ? current : new Set(current).add(message.task_id),
            );
          }
          if (message.type === "rate_limit_event") {
            const rateLimitInfo = message.rate_limit_info;
            if (!rateLimitInfo) return;
            warmBlockedReason = claudeKeepWarmRateLimitBlock(rateLimitInfo);
            const warmLimitKey = rateLimitInfo.rateLimitType ?? "unknown";
            if (warmBlockedReason === null) warmAccountLimits.delete(warmLimitKey);
            else warmAccountLimits.set(warmLimitKey, warmBlockedReason);
            warmBlockedReason = warmAccountLimits.values().next().value ?? null;
            if (warmBlockedReason !== null) yield* stopWarmSessions;
            const names = adapterOptions.scopedLimitNames
              ? yield* Ref.get(adapterOptions.scopedLimitNames)
              : { overageIncluded: undefined };
            const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
            const now = yield* DateTime.now;
            if (update && adapterOptions.onUsageLimits) {
              yield* adapterOptions.onUsageLimits({
                ...update,
                checkedAt: DateTime.formatIso(now),
              });
            }
            const context = yield* Ref.get(activeTurn);
            if (context === null) {
              // A rejected window can open the CLI's notification wake,
              // before the continuation turn exists to record it on. Park
              // the frame with the wake output so the drain replays it to
              // the turn; dropping it here loses the reset time the
              // provider just reported.
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
              });
              return;
            }
            const overageAllowed =
              rateLimitInfo.overageStatus === "allowed" ||
              rateLimitInfo.overageStatus === "allowed_warning" ||
              rateLimitInfo.isUsingOverage === true ||
              rateLimitInfo.overageInUse === true;
            const blocked =
              rateLimitInfo.status === "rejected" &&
              !overageAllowed &&
              !isClaudeNonResettingRateLimit(rateLimitInfo);
            const limitType = rateLimitInfo.rateLimitType ?? "unknown";
            if (blocked) {
              context.rejectedRateLimitTypes.add(limitType);
              const rejectedWindows =
                update?.windows?.filter((window) => window.limited).map((window) => window.id) ??
                [];
              context.rateLimitWindowIds.set(
                limitType,
                rejectedWindows.length > 0 ? rejectedWindows : [limitType],
              );
              const resetMs = (rateLimitInfo.resetsAt ?? NaN) * 1000;
              context.rateLimitResetTimes.set(
                limitType,
                Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
                  ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
                  : null,
              );
            } else if (
              rateLimitInfo.status === "allowed" ||
              rateLimitInfo.status === "allowed_warning" ||
              overageAllowed
            ) {
              context.rejectedRateLimitTypes.delete(limitType);
              context.rateLimitResetTimes.delete(limitType);
              context.rateLimitWindowIds.delete(limitType);
            }
            // Claude Code names the window or overage state of a plan limit. Without either, its next
            // message can be a credits error or a brief API limit, and neither pauses the turn.
            const planLimit =
              rateLimitInfo.rateLimitType !== undefined ||
              rateLimitInfo.overageStatus !== undefined;
            // Rejected windows pause the SDK without ending its turn. Overage
            // and warnings keep running; repeats of a window need only one notice.
            if (blocked && planLimit) {
              const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
              if (!context.announcedUsageLimits.has(limitKey)) {
                context.announcedUsageLimits.add(limitKey);
                const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
                const notice = describeClaudeUsageLimit(
                  rateLimitInfo,
                  DateTime.toEpochMillis(now),
                  names,
                );
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
            return;
          }
          const hookFailure = claudeHookFailure(message);
          if (hookFailure !== null) {
            openingHookFailures.push(hookFailure);
            return;
          }
          const running = Ref.getUnsafe(activeTurn);
          const context =
            running === null
              ? yield* settledTurnForSubagentFrame(liveQuery.nativeThreadId, message)
              : (yield* belongsToWaitingWake(running, message))
                ? null
                : running;
          if (context === null) {
            if (
              isClaudeLocalCommandEcho(message) ||
              isClaudeConversationNotFoundResult(message) ||
              closesOldTasks(liveQuery, message)
            ) {
              return;
            }
            // A workflow is normally launched in the background, so most of its
            // run happens after the turn that started it has settled. Nothing
            // here can build turn items or nodes without a turn context, but the
            // coordinator entity is what Lineage renders, so refresh it from the
            // session registry and a live run keeps reporting its phases, members
            // and usage instead of freezing at turn end.
            yield* applyWorkflowProgressWithoutTurn(message);
            // task_notification must buffer wake evidence while still tracked
            // on the roster; clearing first would drop the wake pin.
            if (message.type === "system" && message.subtype === "task_notification") {
              yield* bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              // Wake delivery must not delay a known child's actual outcome.
              // Record wake evidence first, while the child is still running.
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
              const hasBufferedStart =
                (yield* Ref.get(wakeBuffers))
                  .get(liveQuery.nativeThreadId)
                  ?.messages.some(
                    (entry) =>
                      entry.type === "system" &&
                      entry.subtype === "task_started" &&
                      entry.task_id === message.task_id,
                  ) ?? false;
              // Starts and workflow transcripts still need the continuation's
              // context. A pending Stop must receive its native outcome now.
              const canApplyOutcome =
                subagentStopOutcomes.has(message.task_id) ||
                (!hasBufferedStart && registered?.task.workflow === undefined);
              if (registered !== undefined && settled !== undefined && canApplyOutcome) {
                yield* discardBufferedSubagentStarts(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  message,
                );
                yield* applySubagentOutcome({
                  context: settled,
                  taskId: message.task_id,
                  ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                  workflowFrame: message,
                  nativeOutcome: message,
                  result: claudeTaskReport(message),
                  status: claudeTaskOutcome(message.status),
                  onlyIfRunningInRun: registered.task.runId,
                });
              }
            } else {
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              yield* bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
            }
            return;
          }
          // The next root tool round carries notices that arrived during the last request.
          if (
            (context.pendingCommandWake || context.owesSubagentWake) &&
            message.type === "user" &&
            message.parent_tool_use_id == null &&
            claudeToolResultBlocksFromUserMessage(message).length > 0
          ) {
            context.pendingCommandWake = false;
            context.owesSubagentWake = false;
          }
          if (message.type === "assistant" || message.type === "user") {
            yield* trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });
            yield* withdrawReplies(context, claudeWithdrawnMessages(message));
          }

          if (input.replayed !== true) yield* meterFrame(context, message);

          // Subagent narration belongs to its child thread, never the parent log.
          if (message.type === "stream_event" && !message.parent_tool_use_id) {
            yield* handleRootStreamEvent(context, message.event);
            return;
          }
          if (
            message.type === "assistant" &&
            !message.parent_tool_use_id &&
            !context.reasoning.snapshots.has(message.uuid)
          ) {
            context.reasoning.snapshots.add(message.uuid);
            // A non-streaming retry can start with a tool or thought instead of text.
            // Claude Code's own synthetic errors don't replace the interrupted reply.
            if (message.message.id !== context.reasoning.messageId) {
              if (message.message.model !== "<synthetic>" && message.error === undefined)
                yield* endWriting(context, "cancelled");
              yield* endBrokenThinking(context);
            }
            // The SDK emits one assistant snapshot per completed content block.
            // Count thinking blocks separately so snapshots share the streamed ID.
            for (const block of message.message.content) {
              if (block.type !== "thinking") {
                const update = context.reasoning.lastThinking;
                context.reasoning.lastThinking = null;
                if (
                  block.type === "tool_use" &&
                  update !== null &&
                  update.text.trim() !== "" &&
                  update.messageId === message.message.id &&
                  update.followsThinking &&
                  claudeWritesUpdatesAsThinking(message.message.model)
                ) {
                  // Same item ID, so the update replaces the Thought in place.
                  yield* emitAssistantTextArtifacts({
                    context,
                    nativeItemId: update.itemId,
                    text: update.text,
                  });
                }
                continue;
              }
              const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
              context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
              const itemId = `${message.message.id}:thinking:${index}`;
              yield* ensureReasoningBlock(context, itemId);
              const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
              const completedText = yield* reasoningDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                ...(finalText ? { finalText } : {}),
                emitEmpty: false,
              });
              const previous = context.reasoning.lastThinking;
              // An empty block still counts as the reasoning ahead of an
              // update: the default display returns it without text, so the
              // update (a steer reply, a progress line) follows an empty block.
              context.reasoning.lastThinking = {
                messageId: message.message.id,
                itemId,
                text: completedText,
                followsThinking: previous !== null && previous.messageId === message.message.id,
              };
            }
          }

          if (
            message.type === "assistant" &&
            message.parent_tool_use_id === null &&
            input.replayed !== true
          ) {
            context.nativeMessageCursor = message.uuid;
            if (message.error === undefined) context.hasRootAssistantMessage = true;
            context.latestAssistantError = message.error;
          } else if (
            context.nativeMessageCursor === null &&
            input.replayed !== true &&
            message.type === "user" &&
            message.parent_tool_use_id === null &&
            message.uuid !== undefined &&
            isClaudeLocalCommandEcho(message) &&
            field(field(message, "local_command_run"), "command") === "compact"
          ) {
            // A manual /compact can end without an assistant reply. Its output follows
            // the summary in Claude's transcript, so a rewind keeps the compaction.
            context.nativeMessageCursor = message.uuid;
          }

          if (message.type === "system" && message.subtype === "status") {
            if (message.status !== "compacting" && message.compact_result !== "success") {
              const budget = pdfBudgets.get(context.nativeThreadId);
              if (budget !== undefined) budget.compacting = null;
            }
            // Claude announces compaction before it summarizes, which can take
            // a minute; show it then instead of only once the boundary lands.
            if (message.status === "compacting" && context.compaction === null) {
              const budget = pdfBudgets.get(context.nativeThreadId);
              if (budget !== undefined) budget.compacting = { ...budget.committed };
              const startedAt = yield* DateTime.now;
              context.compaction = { nativeItemId: message.uuid, startedAt };
              yield* emitClaudeCompactionItem({
                context,
                nativeItemId: message.uuid,
                status: "running",
                startedAt,
              });
            } else if (
              message.status !== "compacting" &&
              context.compaction !== null &&
              message.compact_result === "failed"
            ) {
              const pending = context.compaction;
              context.compaction = null;
              yield* emitClaudeCompactionItem({
                context,
                nativeItemId: pending.nativeItemId,
                status: "failed",
                startedAt: pending.startedAt,
              });
            }
          }

          if (message.type === "system" && message.subtype === "compact_boundary") {
            // The SDK can send the boundary without a preceding status frame.
            adoptedCompactions.delete(context.nativeThreadId);
            yield* Deferred.succeed(context.compactionPrepareClosed, undefined);
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            latestModelRequest = undefined;
            const budget = pdfBudgets.get(context.nativeThreadId);
            if (budget !== undefined) {
              const compacted = budget.compacting ?? { ...budget.committed };
              // Unknown leaves everything counted, so a request can never grow too large.
              const kept = yield* attachmentsKeptByCompaction(
                context.nativeThreadId,
                compacted,
                message.compact_metadata,
              );
              if (kept !== undefined) {
                budget.committed.pages += kept.pagesUsed - compacted.pages;
                budget.committed.bytes += kept.bytesUsed - compacted.bytes;
              }
              budget.compacting = null;
              yield* persistAttachmentBudget(context.nativeThreadId);
            }

            const now = yield* DateTime.now;
            const liveQuery = yield* Ref.get(queryContext);
            if (liveQuery !== null) {
              delete liveQuery.overviewStatus;
              liveQuery.overviewContextVersion = (liveQuery.overviewContextVersion ?? 0) + 1;
            }
            // The boundary completes the row its announcement started.
            const pending = context.compaction;
            context.compaction = null;
            const nativeItemId = pending?.nativeItemId ?? message.uuid;
            const postTokens = message.compact_metadata.post_tokens;
            const afterTokenCount =
              typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
                ? Math.round(postTokens)
                : undefined;
            context.measuredContext = undefined;
            if (afterTokenCount !== undefined) {
              yield* publishContextUsage(context, {
                usedTokens: afterTokenCount,
                maxTokens: getModelContextWindow(context.input.modelSelection) ?? null,
                updatedAt: DateTime.formatIso(now),
              });
            }
            yield* emitClaudeCompactionItem({
              context,
              nativeItemId,
              status: "completed",
              startedAt: pending?.startedAt ?? now,
              ...(message.compact_metadata.pre_tokens === undefined
                ? {}
                : { beforeTokenCount: message.compact_metadata.pre_tokens }),
              ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
            });
            return;
          }

          if (message.type === "system" && message.subtype === "model_refusal_fallback") {
            yield* withdrawReplies(context, message.retracted_message_uuids ?? []);
            // Native compaction owns this turn, even if it finishes before the watcher catches up.
            yield* Deferred.succeed(context.compactionPrepareClosed, undefined);
          }
          let mcpErrors: Readonly<Record<string, string>> | undefined;
          for (const server of claudeMcpServerStates(message)) {
            const key = `${context.input.threadId}:${server.name}`;
            if (!server.failed) reportedProblems.delete(key);
            else if (!reportedProblems.has(key)) {
              reportedProblems.add(key);
              mcpErrors ??= yield* input.query.mcpServerErrors ?? Effect.succeed({});
              yield* emitClaudeNotice(
                context,
                `mcp-failed:${context.providerTurnId}:${server.name}`,
                mcpFailureNotice({ ...server, error: mcpErrors[server.name] }),
              );
            }
          }
          if (message.type === "system" && message.subtype === "init") {
            for (const failure of openingHookFailures.splice(0)) {
              const key = `${context.input.threadId}:${failure}`;
              if (reportedProblems.has(key)) continue;
              reportedProblems.add(key);
              yield* emitClaudeNotice(
                context,
                `hook-failed:${context.providerTurnId}:${failure}`,
                failure,
              );
            }
            const present = new Set(message.mcp_servers?.map(({ name }) => name));
            for (const name of input.query.lateMcpServers ?? []) {
              const key = `${context.input.threadId}:${name}`;
              if (present.has(name) || reportedProblems.has(key)) continue;
              reportedProblems.add(key);
              yield* emitClaudeNotice(
                context,
                `mcp-late:${context.providerTurnId}:${name}`,
                `The MCP server “${name}” does not answer. This chat starts without it and adds it once it does.`,
              );
            }
          }
          // `/clear` starts a new session in this process, without the skills it had loaded.
          if (message.type === "conversation_reset") liveQuery.hasSkillHooks = false;
          const statusLine = claudeStatusLine(message);
          if (statusLine !== null) {
            yield* emitClaudeNotice(
              context,
              message.uuid ?? `status-line:${context.providerTurnId}:${statusLine}`,
              statusLine,
            );
            context.assistant.statusLine = text(Reflect.get(message, "content"));
            return;
          }
          const stopHook = claudeStopHookNotice(
            message,
            goalsByNativeThread.get(context.nativeThreadId) ?? null,
          );
          // The same objection again in one turn keeps its first line.
          if (stopHook !== null)
            yield* emitClaudeNotice(
              context,
              `stop-hook:${context.providerTurnId}:${stopHook}`,
              stopHook,
            );

          if (message.type === "system" && message.subtype === "api_retry") {
            const updatedAt = yield* DateTime.now;
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const retry: OrchestrationV2ProviderRetry = {
              attempt: Math.max(1, Math.trunc(message.attempt)),
              maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
            };
            const wait = claudeRetryWait(message, updatedAt);
            const failure = wait?.failure ?? providerFailureFromApiRetry(message);
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
            // Settling the turn can interrupt the timer after its failure handler has started.
            const expiryWatch = yield* sleepWhileAwake(
              PROVIDER_RETRY_BUDGET_MS + (wait?.waitMs ?? 0),
            ).pipe(
              Effect.andThen(
                failExpiredProviderRetry(context, updatedAt).pipe(Effect.forkIn(sessionScope)),
              ),
              Effect.forkIn(sessionScope),
            );
            if (previous !== undefined) yield* Fiber.interrupt(previous.expiryWatch);
            const state: ActiveClaudeProviderRetry = {
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              lastAttemptAt: updatedAt,
              expiryWatch,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal,
                failure,
                retry,
                status: "running",
                startedAt: state.startedAt,
                updatedAt,
              }),
            });
            return;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            const now = yield* DateTime.now;
            // The CLI writes <synthetic> frames itself; they are not the API answering again.
            if (message.message.model !== "<synthetic>") {
              yield* completeProviderRetry(context, now);
            }
            // `<synthetic>` frames (usage limits, sign-in errors, /goal status)
            // are generated by the CLI and report zero usage, not the context.
            if (
              message.parent_tool_use_id === null &&
              message.message.usage != null &&
              message.message.model !== "<synthetic>"
            ) {
              const snapshotUsage = message.message.usage;
              const stream = context.streamUsage;
              if (stream === null || stream.messageId !== message.message.id) {
                // Remember the request so a compaction can mark its later snapshots stale.
                context.streamUsage = {
                  messageId: message.message.id,
                  model: message.message.model,
                  usage: snapshotUsage,
                };
                yield* emitContextUsage(context, snapshotUsage);
              } else if (
                stream.usage !== null &&
                claudeMessageInputTokens(claudeContextSample(stream.usage)) <= 0 &&
                claudeMessageInputTokens(claudeContextSample(snapshotUsage)) > 0
              ) {
                stream.usage = {
                  ...snapshotUsage,
                  output_tokens: Math.max(
                    optionalClaudeUsageTokenCount(snapshotUsage.output_tokens) ?? 0,
                    optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0,
                  ),
                };
                yield* emitContextUsage(context, stream.usage);
              }
            }
            const parentToolUseId = message.parent_tool_use_id;
            const snapshotModel =
              typeof message.message.model === "string" ? message.message.model.trim() : "";
            const model =
              snapshotModel.length === 0 || snapshotModel === "<synthetic>"
                ? undefined
                : canonicalClaudeSubagentModel(subagentModelCatalog, snapshotModel);
            if (parentToolUseId !== null && model !== undefined) {
              const subagent = yield* resolveSubagentByToolUseId(context, parentToolUseId);
              if (subagent === undefined) {
                rememberPendingClaudeSubagentLaunch(
                  pendingSubagentLaunchesByToolUseId,
                  parentToolUseId,
                  { model },
                );
              } else if (subagent.task.status === "running" && subagent.task.model !== model) {
                yield* updateClaudeSubagentNode({
                  context,
                  taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                  toolUseId: parentToolUseId,
                  model,
                  status: subagent.task.status,
                });
              }
            }
          }

          yield* followSubagentRetry(context, message);

          const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (
            frameParentToolUseId !== null &&
            (yield* resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
          ) {
            // Owner not registered yet: hold the frame rather than letting its
            // text and tools fall back to the parent thread.
            const droppedToolUseId = yield* Ref.modify(
              pendingSubagentFramesByToolUseId,
              (current) => {
                const frames = current.get(frameParentToolUseId) ?? [];
                if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
                  return [frameParentToolUseId, current] as const;
                }
                const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
                const oldest = next.keys().next();
                if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
                  next.delete(oldest.value);
                  return [oldest.value, next] as const;
                }
                return [null, next] as const;
              },
            );
            if (droppedToolUseId !== null) {
              yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
                providerTurnId: context.providerTurnId,
                parentToolUseId: droppedToolUseId,
              });
            }
            return;
          }

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            return;
          }

          if (message.type === "system" && message.subtype === "task_started") {
            if (isClaudeNonSubagentTask(message)) {
              const tailedCall =
                message.tool_use_id === undefined
                  ? undefined
                  : findToolCall(context, message.tool_use_id);
              if (
                taskOutputRoots.length > 0 &&
                message.task_type === "local_bash" &&
                // Older Claude Code builds omit the flag on foreground calls.
                message.is_backgrounded !== true &&
                tailedCall?.classification.itemType === "command_execution" &&
                !taskOutputTails.has(tailedCall.nativeItemId)
              ) {
                const itemId = idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId: tailedCall.itemKey,
                });
                const stop = yield* Deferred.make<void>();
                const env = liveQuery.options.env ?? adapterOptions.environment;
                const configDir =
                  claudeHistoryConfigDir(env, taskOutputCwd) ??
                  path.join(yield* HostProcess.HomeDirectory, ".claude");
                const fiber = yield* tailClaudeTaskOutput({
                  roots: taskOutputRoots,
                  settings: {
                    // Claude ignores project settings when picking its temp directory.
                    files: skillOverrideSettingsPaths(
                      path,
                      configDir,
                      undefined,
                      yield* HostProcess.Platform,
                      env,
                    ),
                    launch: liveQuery.options.extraArgs?.["settings"],
                  },
                  cwd: taskOutputCwd ?? undefined,
                  sessionId: message.session_id,
                  taskId: message.task_id,
                  stop,
                  onChunk: (chunk) =>
                    emitProviderEvent({
                      type: "command_output.delta",
                      driver: CLAUDE_PROVIDER,
                      threadId: tailedCall.threadId,
                      itemId,
                      chunk,
                    }),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.forkIn(sessionScope),
                );
                taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
              }
              context.ignoredTaskIds.add(message.task_id);
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: context,
              });
            } else {
              const launch =
                message.tool_use_id === undefined
                  ? undefined
                  : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
              if (message.tool_use_id !== undefined) {
                pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
              }
              const owner =
                launch?.ownerToolUseId === undefined
                  ? undefined
                  : yield* resolveSubagentByToolUseId(context, launch.ownerToolUseId);
              // With no model of its own, a nested subagent runs on its
              // owner's (the SDK's default for a subagent's Agent call).
              const model = launch?.model ?? owner?.task.model ?? undefined;
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              // A workflow coordinator retains its existing continuation lifecycle.
              const isWorkflow =
                claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
              const reopen =
                isWorkflow ||
                registered === undefined ||
                registered.task.status !== "running" ||
                (message.tool_use_id !== undefined &&
                  message.tool_use_id !== registered.runToolUseId) ||
                resumedSubagentStarts.has(message);
              // A nested subagent's end goes to its owner, so it never wakes the root.
              if (
                message.is_backgrounded === true &&
                !(yield* isNestedSubagentTask(message.task_id))
              ) {
                yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
                  new Set(current).add(message.task_id),
                );
              }
              yield* recoverResumedClaudeSubagent({
                context,
                nativeThreadId: liveQuery.nativeThreadId,
                taskId: message.task_id,
                toolUseId: message.tool_use_id,
                title: message.description,
              });
              // A workflow coordinator is marked as one the moment it starts, so
              // Lineage can expand it before the first member spawns rather than
              // after the first progress snapshot.
              // `meta.name` from the workflow script; only workflow tasks carry it.
              const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

              // `task_started` also carries `subagent_type` directly, which preserves
              // the type when a resumed or replayed start has no in-memory launch entry.
              const nativeType = launch?.nativeType ?? text(message.subagent_type);

              yield* updateClaudeSubagentNode({
                context: registered === undefined ? (launch?.context ?? context) : context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
                ...(model === undefined ? {} : { model }),
                ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
                ...(nativeType === undefined ? {} : { nativeType }),
                ...(owner === undefined ? {} : { owner }),
                ...(isWorkflow
                  ? {
                      workflowFrame: message,
                      ...(workflowName === undefined ? {} : { workflowName }),
                    }
                  : {}),

                title: message.description,
                status: "running",
                reopen,
                ...(message.is_backgrounded === true ? { background: true } : {}),
              });
              // A resume supersedes earlier buffered starts and outcomes for this task.
              // Replaying a start preserves the completion buffered after it.
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (entry === undefined) return current;
                const replayIndex = entry.messages.indexOf(message);
                const messages = entry.messages.filter(
                  (buffered, index) =>
                    !(
                      (replayIndex === -1 || index < replayIndex) &&
                      buffered.type === "system" &&
                      (buffered.subtype === "task_started" ||
                        buffered.subtype === "task_notification") &&
                      buffered.task_id === message.task_id
                    ),
                );
                return messages.length === entry.messages.length
                  ? current
                  : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_progress") {
            const progress = message.description.trim();
            const isBackgroundTask = yield* hasPendingBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            // A workflow frame is worth an update even with an empty description:
            // it carries the phase plan, the member roster and the run's usage.
            const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
            const isWorkflowCoordinator =
              (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
              undefined;
            if (
              (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !isBackgroundTask
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(progress.length === 0 ? {} : { progress }),
                workflowFrame: message,
                status: "running",
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_notification") {
            if (claudeHandedBackReport(message) !== undefined) context.receivedHandback = true;
            // A live outcome supersedes earlier idle starts. During replay only
            // remove frames before this notification, preserving a later resume.
            if (
              !appliedSubagentOutcomes.has(message) &&
              (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
            ) {
              yield* discardBufferedSubagentStarts(
                liveQuery.nativeThreadId,
                message.task_id,
                message,
              );
            }
            // A wake-replay turn has empty ignoredTaskIds, so opaque-task
            // tracking (live roster, wake eligibility, or the short-lived
            // post-buffer replay tombstone) classifies local_bash before any
            // subagent handling.
            const wasBackgroundTask = yield* isKnownOpaqueBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            if (
              wasBackgroundTask &&
              context.input.appThread.lineage.relationshipToParent === "subagent" &&
              (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
                liveQuery.nativeThreadId,
                message.task_id,
              ))
            )
              context.pendingCommandWake = true;
            // Backgrounded work that ends during a user turn wakes the root after
            // it. Drained wake frames replay here too; they were recorded idle.
            if (!isClaudeProviderContinuationTurn(context.input)) {
              if (wasBackgroundTask) {
                yield* recordWakeReport(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  yield* opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
                );
              } else if (
                !wasBackgroundTask &&
                (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
              ) {
                context.owesSubagentWake = true;
                const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
                yield* recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
                  kind: "subagent",
                  label: registered?.task.title ?? undefined,
                  outcome: claudeTaskOutcome(message.status),
                  childThreadId: registered?.childThreadId,
                });
              }
            }
            // A resume starts the subagent again and says again whether it is backgrounded.
            yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Set(current);
              updated.delete(message.task_id);
              return updated;
            });
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            if (
              !wasBackgroundTask &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !appliedSubagentOutcomes.has(message)
            ) {
              yield* applySubagentOutcome({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                // Terminal usage totals arrive here, after the last snapshot.
                workflowFrame: message,
                nativeOutcome: message,
                result: claudeTaskReport(message),
                status:
                  message.status === "completed"
                    ? "completed"
                    : message.status === "stopped"
                      ? "cancelled"
                      : "failed",
              });
            }
            // Replay tombstone only needs to outlive buffering until this
            // drained/live classification runs; drop it so it cannot leak.
            if (wasBackgroundTask) {
              yield* clearOpaqueBackgroundTaskReplayTombstone(
                liveQuery.nativeThreadId,
                message.task_id,
              );
            }
          }

          const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
            const frameId = message.type === "assistant" ? message.uuid : undefined;
            if (
              replayedToolFrame(
                "start",
                frameId,
                toolCallKeyFor(context, toolUse.id, frameParentToolUseId),
              )
            )
              continue;
            const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
            if (
              toolUse.name === "ScheduleWakeup" &&
              inputRecordValue(nativeToolInput, "stop") === true
            )
              liveQuery.timers?.stopWakeup();
            if (toolUse.name === "ScheduleWakeup" || toolUse.name === "CronCreate") {
              const prompt = inputRecordValue(nativeToolInput, "prompt");
              if (typeof prompt === "string" && prompt.length > 1_000)
                liveQuery.timerPrompts.add(prompt);
            }
            if (toolUse.name === "Agent") {
              rememberClaudeSubagentLaunch(
                subagentModelCatalog,
                context,
                pendingSubagentLaunchesByToolUseId,
                toolUse.id,
                nativeToolInput,
                parentToolUseIdFromSdkMessage(message),
              );
              continue;
            }
            if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "todo_list",
                steps: claudeTodoSteps(nativeToolInput),
              }).pipe(Effect.orDie);
            }
            yield* ensureToolCallStarted({
              context,
              nativeItemId: toolUse.id,
              frameId,
              toolName: toolUse.name,
              toolInput: nativeToolInput,
              parentToolUseId: parentToolUseIdFromSdkMessage(message),
              presentation:
                toolPresentations.get(toolUse.id) ??
                mcpToolPresentation({
                  toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
                }),
            });
            const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
            if (heldPlan !== undefined) {
              heldProposedPlansByToolUseId.delete(toolUse.id);
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "proposed_plan",
                markdown: heldPlan,
              }).pipe(Effect.orDie);
            }
          }

          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
            const parentToolUseId = parentToolUseIdFromSdkMessage(message);
            const callKey = toolCallKeyFor(context, toolResult.tool_use_id, parentToolUseId);
            if (replayedToolFrame("result", message.uuid, callKey)) continue;
            // Claude may still report a rejection for a call that ended with its subagent.
            // A new call after a resume takes precedence, even under the same id.
            const early = earlySubagentRequests.get(callKey);
            const open =
              early === undefined
                ? findToolCall(context, toolResult.tool_use_id, parentToolUseId)
                : yield* ensureToolCallStarted({
                    context,
                    nativeItemId: toolResult.tool_use_id,
                    parentToolUseId,
                    ...early,
                  });
            const closed = closedToolCalls.get(callKey);
            if (open === undefined && closed?.endedWithSubagent) continue;
            const subagent = yield* resolveSubagentByToolUseId(context, toolResult.tool_use_id);
            const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
            // Independent of the branches below: unlike the Agent tool, a
            // Workflow tool_use is an ordinary tool call and so lands in
            // toolCalls, which skips the subagent branch entirely. Its launch
            // acknowledgement is the only carrier of the run's filesystem
            // handles, so harvest them wherever the result arrives.
            if (subagent !== undefined && runHandles !== undefined) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                workflowRunHandles: runHandles,
                // The acknowledgement arrives at launch, so the coordinator
                // is still running; a late one is dropped by the same
                // terminal protection that guards every other update.
                status: "running",
                background: true,
              });
            }
            // Stop answers a running tool with a user-rejected error; a real
            // error that arrives after the interrupt still reads as failed.
            // The Stop can be the turn's or that of the subagent that made the call.
            const callerToolUseId = parentToolUseIdFromSdkMessage(message);
            const stopped =
              isClaudeToolStopped(message, toolResult.tool_use_id) &&
              ((yield* Ref.get(interruptedTurns)).has(context.providerTurnId) ||
                (callerToolUseId !== null &&
                  (yield* resolveSubagentByToolUseId(context, callerToolUseId))?.task.status ===
                    "cancelled"));
            // A resume task_started reuses the resuming tool call's
            // tool_use_id (e.g. SendMessage), whose tool_result only
            // acknowledges delivery. Only the Agent launch's tool_result may
            // terminalize the subagent, and Agent tool_uses never enter
            // toolCalls (they project as subagent rows instead).
            if (subagent !== undefined && open === undefined) {
              // A background Agent launch resolves its tool_use immediately
              // with an async-launch ACK while the task keeps running; only
              // the eventual task_notification terminalizes the subagent.
              if (
                !isClaudeToolResultError(toolResult) &&
                (runHandles !== undefined || isClaudeSubagentAsyncLaunchAck(output))
              ) {
                // The lead's call returned: it no longer waits on this child.
                if (runHandles === undefined && subagent.foreground) {
                  yield* updateClaudeSubagentNode({
                    context,
                    taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                    toolUseId: toolResult.tool_use_id,
                    status: "running",
                    background: true,
                  });
                }
                continue;
              }
              // Its own Stop already ended it; the call's error only says so again.
              if (subagent.task.status === "cancelled" && isClaudeToolResultError(toolResult)) {
                continue;
              }
              const result = stopped ? "" : claudeSubagentResultText(output);
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                ...(result.length === 0 ? {} : { result }),
                status: !isClaudeToolResultError(toolResult)
                  ? "completed"
                  : stopped
                    ? "cancelled"
                    : "failed",
              });
              continue;
            }
            const agentInput = pendingSubagentLaunchesByToolUseId.get(
              toolResult.tool_use_id,
            )?.input;
            const toolCall =
              open ??
              (agentInput === undefined ? closed?.call : undefined) ??
              (yield* ensureToolCallStarted({
                context,
                nativeItemId: toolResult.tool_use_id,
                toolName:
                  agentInput !== undefined ? "Agent" : toolNameFromClaudeToolResult(toolResult),
                toolInput: agentInput ?? EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                parentToolUseId,
              }));
            const completedAt = yield* DateTime.now;
            // Claude reports the refusal that hands a plan over as an error.
            const planCaptured = outputFromClaudeToolResult(toolResult) === CLAUDE_PLAN_CAPTURED;
            const toolNonExecutionKind = planCaptured
              ? undefined
              : claudeToolNonExecutionKind(message, toolResult.tool_use_id);
            const artifacts = buildToolCallArtifacts({
              context,
              itemKey: toolCall.itemKey,
              nativeItemId: toolCall.nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              providerTurnId: toolCall.providerTurnId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output,
              status:
                toolNonExecutionKind === "cancelled"
                  ? "cancelled"
                  : isClaudeToolResultError(toolResult) && !planCaptured
                    ? stopped
                      ? "interrupted"
                      : "failed"
                    : "completed",
              ...(toolNonExecutionKind === undefined ? {} : { toolNonExecutionKind }),
              startedAt: toolCall.startedAt,
              updatedAt: completedAt,
              presentation: toolCall.presentation,
            });
            yield* stopTaskOutputTail(toolCall.nativeItemId);
            yield* emitToolCallArtifacts(artifacts);
            toolCallsFor(context, toolCall).delete(keyOfToolCall(toolCall));
            rememberClosedToolCall(toolCall);
            // No frame of its own shows a message to a subagent that still works.
            const queued = claudeMessageQueuedForAgent(
              toolCall.toolName,
              claudeNativeToolInputValue(toolCall.input),
              claudeNativeToolOutputValue(output),
            );
            const recipient =
              queued && (yield* Ref.get(sessionSubagentsByTaskId)).get(queued.taskId);
            if (queued && recipient) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `task:${queued.taskId}:prompt:${toolCall.nativeItemId}`,
                senderThreadId: toolCall.threadId,
                threadId: recipient.childThreadId,
                rootNodeId: recipient.childRootNodeId,
                role: "user",
                text: queued.message,
                ordinal: ++recipient.nextChildItemOrdinal,
                now: completedAt,
              });
            }
            // A subagent's task tools must not replace the parent's list.
            if (parentToolUseId === null && !isClaudeToolResultError(toolResult)) {
              if (toolCall.toolName === "Skill") {
                const skillInput = claudeNativeToolInputValue(toolCall.input);
                const skill =
                  typeof skillInput === "object" &&
                  skillInput !== null &&
                  "skill" in skillInput &&
                  typeof skillInput.skill === "string"
                    ? skillInput.skill.replace(/^\//u, "")
                    : undefined;
                if (skill !== undefined) {
                  if (!hookSkills.has(skill)) {
                    yield* userInvocableSkillNames(
                      context.input.runtimePolicy.cwd,
                      liveQuery.options,
                      hookSkills,
                    );
                  }
                  if (hookSkills.has(skill)) liveQuery.hasSkillHooks = true;
                }
              }
              const taskLists = yield* Ref.get(taskListsBySession);
              // `/clear` starts a new session, and with it an empty list.
              const sessionId = currentNativeSessionId(liveQuery.nativeThreadId);
              // Unknown here after a restart: the call changes a list Claude already had.
              const stored =
                !taskLists.has(sessionId) &&
                (toolCall.toolName === "TaskCreate" || toolCall.toolName === "TaskUpdate")
                  ? yield* readClaudeTaskList(sessionId)
                  : undefined;
              const taskList =
                applyClaudeTaskTool(
                  stored ?? taskLists.get(sessionId) ?? new Map(),
                  toolCall.toolName,
                  claudeNativeToolInputValue(toolCall.input),
                  claudeNativeToolOutputValue(output),
                ) ?? stored;
              if (taskList !== undefined) {
                yield* Ref.set(taskListsBySession, new Map(taskLists).set(sessionId, taskList));
                // One list per turn, updated in place; a later turn supersedes it.
                yield* emitClaudePlanProjection({
                  context,
                  nativeItemId: `claude-tasks:${context.providerTurnId}`,
                  kind: "todo_list",
                  steps: claudeTaskSteps(taskList),
                }).pipe(Effect.orDie);
              }
            }
          }

          const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId !== null) {
            // Claude never streams subagent output, so each thinking block
            // arrives whole in its own snapshot and lands in the child thread.
            const thinking = message.message.content.flatMap((block) =>
              block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
            );
            const subagent =
              thinking.length === 0
                ? undefined
                : yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent !== undefined) {
              const now = yield* DateTime.now;
              for (const [index, text] of thinking.entries()) {
                const nativeItemId = `${message.uuid}:thinking:${index}`;
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: subagent.childThreadId,
                    runId: null,
                    nodeId: subagent.childRootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "strong",
                    },
                    parentItemId: null,
                    ordinal: ++subagent.nextChildItemOrdinal,
                    type: "reasoning",
                    title: "Thinking",
                    text,
                    streaming: false,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
          }
          const assistantText = assistantTextFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId === null)
            context.assistant.lastReply = undefined;
          if (
            assistantText !== null &&
            assistantText.text.length > 0 &&
            assistantParentToolUseId !== null
          ) {
            // Subagent text belongs to the subagent's child thread, never the
            // parent transcript. Unowned frames were already held above.
            const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent === undefined) {
              return;
            }
            const now = yield* DateTime.now;
            // One native message arrives as one snapshot per content block.
            const nativeMessageId =
              message.type === "assistant" && typeof message.message.id === "string"
                ? message.message.id
                : null;
            const reply = withoutClaudeMemoryMarks(assistantText.text);
            subagent.lastAssistantText =
              nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
                ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                : reply;
            subagent.lastAssistantMessageId = nativeMessageId;
            yield* emitSubagentConversationMessage({
              nativeItemId: assistantText.nativeItemId,
              threadId: subagent.childThreadId,
              rootNodeId: subagent.childRootNodeId,
              role: "assistant",
              text: reply,
              ordinal: ++subagent.nextChildItemOrdinal,
              now,
            });
            return;
          }
          if (assistantText !== null && assistantText.text.length > 0) {
            const writesStreamed =
              message.type === "assistant" &&
              context.assistant.writing !== null &&
              context.assistant.writing.messageId === message.message.id;
            const reply = writesStreamed
              ? yield* endWriting(
                  context,
                  "completed",
                  assistantText.text,
                  assistantText.nativeItemId,
                )
              : yield* emitAssistantTextArtifacts({ context, ...assistantText });
            context.assistant.lastReply = reply;
            return;
          }

          // A zero-turn task-notification-origin result is almost always
          // lifecycle debris, so it must not finalize a normal turn or supply
          // fallback assistant text. Provider continuation turns still consume
          // it when draining buffered wake messages.
          //
          // "Almost always" is the honest word: num_turns is a workload count,
          // not a causal link to the prompt this turn is waiting on. A genuine
          // wake that fails before any model turn also reports zero, and is
          // dropped here, so that turn hangs until query exit. Narrowing the
          // drop to zero-turn results only shrinks a pre-existing drop; closing
          // the residue needs a correlation id on the result, which the wire
          // does not carry today.
          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input) &&
            message.num_turns === 0
          ) {
            // Routine lifecycle noise, so debug rather than warning: interrupt
            // recovery produces this every time.
            yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
            return;
          }

          // The converse of the drop above, and the case actually worth
          // watching: a positive-turn task-notification result settling a turn
          // T3 did not mark as a continuation. That is the hang fix working,
          // but it is also the shape a stale result would take if one ever
          // carried model turns, which nothing on the wire lets us rule out.
          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input)
          ) {
            // The prompt's result already arrived. This wake cannot settle the
            // turn while a separately queued steer still awaits its own echo.
            if (context.heldResult !== undefined && claudeEchoedPromptUuids(message).length === 0)
              return;
            context.pendingCommandWake = false;
            // This user turn ran the wake itself, so no offer will name its work.
            yield* clearWakeReports(liveQuery.nativeThreadId);
            yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
          }

          if (message.type === "result") absorbHeldResult(context);
          // Failed result text belongs on the terminal-failure item, including
          // structured failures whose SDK result still has is_error=false.
          const resultText =
            message.type === "result" &&
            ((message.subtype === "success" &&
              message.is_error &&
              claudeUncheckedActions(message) === null) ||
              terminalStatusFromResult(message) === "failed")
              ? null
              : resultTextFromSdkMessage(message);
          const survivingReplyText = [...context.assistant.replies.values()].at(-1)?.message.text;
          const needsResultFallback =
            context.assistant.replies.size === 0 ||
            context.assistant.writing !== null ||
            (context.assistant.retractedSinceLastReply &&
              resultText !== null &&
              resultText.text !== survivingReplyText);
          if (
            needsResultFallback &&
            context.assistant.fallbackText.length === 0 &&
            resultText !== null &&
            resultText.text.length > 0 &&
            // A turn a hook blocked ends with that hook's line, which the chat already shows.
            resultText.text.trim() !== context.assistant.statusLine
          ) {
            context.assistant.fallbackText = resultText.text;
            context.assistant.fallbackNativeItemId = resultText.nativeItemId;
          }

          if (message.type === "result") {
            const completedAt = yield* DateTime.now;
            const selection = context.input.modelSelection;
            if (claudeContextWindow(selection) === null) {
              const { apiModelId } = compileClaudeModelSelection(selection);
              const window = claudeReportedContextWindow(message.modelUsage, apiModelId);
              if (window !== undefined) {
                reportedContextWindows.set(apiModelId, window);
                const measured = context.measuredContext;
                if (measured !== undefined && measured.maxTokens !== window) {
                  yield* publishContextUsage(context, {
                    ...measured,
                    maxTokens: window,
                    updatedAt: DateTime.formatIso(completedAt),
                  });
                }
              }
            }
            const loginFailed = context.latestAssistantError === "authentication_failed";
            const transientLoginFailure = loginFailed
              ? yield* transientClaudeLoginFailure(context, message, adapterOptions)
              : undefined;
            const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            const reply = context.assistant.lastReply;
            context.assistant.lastReply = undefined;
            if (
              !interrupted &&
              context.acceptedSteer &&
              isClaudeActiveSteeringAbortResult(message)
            ) {
              // Only the last streamed reply was cut off. Its text and message order stay intact.
              if (context.assistant.writing !== null) {
                yield* endWriting(context, "interrupted");
              } else if (message.terminal_reason === "aborted_streaming" && reply) {
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: { ...reply.node, status: "interrupted", completedAt },
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    ...reply.turnItem,
                    status: "interrupted",
                    completedAt,
                    updatedAt: completedAt,
                  },
                });
              }
              context.steeredSegmentUsage.push(message.usage);
              return;
            }
            const creditsRequired = isClaudeCreditsRequiredResult(message);
            const usageLimited =
              !creditsRequired &&
              !loginFailed &&
              (context.rejectedRateLimitTypes.size > 0 ||
                context.latestAssistantError === "rate_limit") &&
              (message.subtype !== "success" ||
                message.api_error_status == null ||
                message.api_error_status === 429) &&
              (message.terminal_reason == null ||
                message.terminal_reason === "api_error" ||
                message.terminal_reason === "blocking_limit");
            // The CLI also labels a 403 authentication_failed. Logging in again
            // can't grant a permission, so show the CLI's own text instead.
            const showResultText =
              message.subtype === "success" &&
              (message.api_error_status === 403 || creditsRequired);
            const signedOut =
              loginFailed &&
              transientLoginFailure === undefined &&
              (message.subtype !== "success" ||
                message.api_error_status == null ||
                message.api_error_status === 401);
            const failureHint = showResultText
              ? message.result
              : signedOut
                ? claudeSignedOutMessage({
                    configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
                    cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
                    usesKey: Boolean(
                      adapterOptions.environment.ANTHROPIC_API_KEY?.trim() ||
                      adapterOptions.environment.ANTHROPIC_AUTH_TOKEN?.trim(),
                    ),
                  })
                : usageLimited
                  ? "Claude usage limit reached. Send the message again once the limit resets."
                  : undefined;
            const resetTimes = Array.from(context.rateLimitResetTimes.values());
            const resetAt =
              resetTimes.length > 0 && resetTimes.every((time) => time !== null)
                ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
                : null;
            const resultFailure = interrupted
              ? null
              : (transientLoginFailure ??
                providerFailureFromResult(
                  message,
                  completedAt,
                  failureHint,
                  usageLimited,
                  signedOut,
                ));
            const rejectedWindowIds = [
              ...new Set(Array.from(context.rateLimitWindowIds.values()).flat()),
            ];
            // A retry can be the only frame that named the reset. Recovery clears it.
            const retryLimit =
              resultFailure?.class === "usage_limit" && resetTimes.length === 0
                ? Ref.getUnsafe(providerRetries).get(context.providerTurnId)?.failure
                : undefined;
            const terminalFailure =
              resultFailure?.class === "usage_limit"
                ? {
                    ...resultFailure,
                    resetAt: resetAt ?? resultFailure.resetAt ?? retryLimit?.resetAt ?? null,
                    ...(rejectedWindowIds.length === 0 ||
                    context.rejectedRateLimitTypes.has("unknown")
                      ? {}
                      : { usageLimitWindowIds: rejectedWindowIds }),
                    // Fable's weekly bucket refusing a Fable turn leaves Opus on the account usable.
                    ...(retryLimit?.usageLimitScope === "model" ||
                    isClaudeModelLimitRejection(context.rejectedRateLimitTypes, rejectedWindowIds)
                      ? { usageLimitScope: "model" as const }
                      : {}),
                  }
                : resultFailure;
            const status = interrupted
              ? "interrupted"
              : terminalStatusFromResult(message, failureHint);
            // Only an echo tells us which prompt ended. Older CLIs may send a
            // single result without UUIDs, so they keep their existing terminal.
            if (
              status === "completed" &&
              terminalFailure === null &&
              context.pendingSteers.size > 0 &&
              claudeEchoedPromptUuids(message).length > 0
            ) {
              // A native reply ended before Claude read the steer. Publish its fallback now,
              // so the later answer cannot replace it or move it past the steer.
              const assistant = context.assistant;
              if (
                assistant.fallbackText &&
                (assistant.replies.size === 0 || assistant.retractedSinceLastReply)
              ) {
                yield* emitAssistantTextArtifacts({
                  context,
                  nativeItemId: assistant.fallbackNativeItemId,
                  text: assistant.fallbackText,
                });
              }
              assistant.fallbackText = "";
              assistant.replies.clear();
              assistant.retractedSinceLastReply = false;
              context.heldResult = message;
              return;
            }
            const earlyEnd =
              status === "completed"
                ? (claudeUncheckedActions(message) ?? claudeEarlyEndNotice(message.terminal_reason))
                : null;
            if (earlyEnd !== null) {
              yield* emitClaudeNotice(context, `early-end:${message.uuid}`, earlyEnd);
            }
            const missing =
              missingConversation.get(context.input.threadId) ===
              currentNativeSessionId(liveQuery.nativeThreadId);
            const promptDropped =
              status === "failed" &&
              (missing ||
                (message.num_turns === 0 && !openedNativeThreads.has(liveQuery.nativeThreadId)));
            if (!isClaudeProviderContinuationTurn(context.input)) {
              yield* markAbsorbedWake(liveQuery.nativeThreadId);
            }
            yield* finalizeActiveTurn({
              context,
              status,
              promptDropped,
              ...(missing ? { threadDisposition: "broken" as const } : {}),
              completedAt,
              result: message,
              ...(terminalFailure === null ? {} : { failure: terminalFailure }),
            });
          }
        });

        // Held subagent frames whose owner this lifecycle frame resolves. The
        // frame's (task_id, tool_use_id) pair is authoritative, so it also
        // fills the tool-use index when task_started lacked a tool_use_id.
        const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
          if (
            message.type !== "system" ||
            (message.subtype !== "task_started" &&
              message.subtype !== "task_progress" &&
              message.subtype !== "task_notification") ||
            message.tool_use_id === undefined ||
            !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
          ) {
            return [];
          }
          const toolUseId = message.tool_use_id;
          const taskId = message.task_id;
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
          );
          return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
            const frames = current.get(toolUseId);
            if (frames === undefined) {
              return [[] as ReadonlyArray<SDKMessage>, current] as const;
            }
            const next = new Map(current);
            next.delete(toolUseId);
            return [frames, next] as const;
          });
        });

        const handleRoutedSdkMessage = (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) =>
          // Only a task's lifecycle frame can name the owner of held frames.
          input.message.type === "system"
            ? handleRoutedSystemMessage(input)
            : handleSdkMessageFrame(input);
        const handleRoutedSystemMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          // Progress or a notification can be the first frame naming a known
          // subagent's tool_use_id; its held frames must precede the result.
          if (input.message.type !== "system" || input.message.subtype !== "task_started") {
            for (const message of yield* takeReleasableSubagentFrames(input.message)) {
              yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
            }
          }
          yield* handleSdkMessageFrame(input);
          // task_started registers its subagent while being handled.
          for (const message of yield* takeReleasableSubagentFrames(input.message)) {
            yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
          }
        });

        // Root tool_use ids among a turn's held frames.
        const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
          new Set(
            context.heldRootFrames.flatMap((frame) =>
              parentToolUseIdFromSdkMessage(frame) === null
                ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
                : [],
            ),
          );

        // Gives held root output to the pending prompt turn.
        const releaseHeldRootFrames = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          context.promptEcho = "confirmed";
          const liveQuery = yield* Ref.get(queryContext);
          const held = context.heldRootFrames.splice(0);
          if (liveQuery === null) {
            return;
          }
          for (const message of held) {
            yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
          }
        });

        // A prompt offered while Claude has a turn of its own queued (a
        // background task or subagent finished, a peer message arrived, a
        // resume reports work the previous process left) is answered only
        // after that turn runs, and the two look alike until each turn's
        // result. Claude echoes the prompt's uuid on the turn that answers
        // it, so a result for another turn (see isClaudeResultForOtherTurn)
        // never settles this one. On a CLI that echoes on the turn's first
        // frame, root output that arrives before the echo is held: the echo
        // releases it to this turn, and another turn's result sends it to the
        // wake buffer and so to a continuation run. The echo lands on the
        // turn's first frame, so the prompt's own turn streams without delay.
        // A CLI that echoes only on the result (or not at all) is never held,
        // exactly as before this gate.
        const handleSdkMessage = (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) =>
          Effect.suspend(() => {
            const context = Ref.getUnsafe(activeTurn);
            // Once the prompt is echoed, a streamed part decides none of this.
            return input.message.type === "stream_event" &&
              (context === null ||
                (context.pendingSteers.size === 0 &&
                  (context.promptUuid === null || context.promptEcho === "confirmed")))
              ? handleRoutedSdkMessage(input)
              : handleGatedSdkMessage(input);
          });
        const handleGatedSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = input.message;
          rememberStreamedFrame(message);
          const context = Ref.getUnsafe(activeTurn);
          if (
            message.type === "assistant" ||
            message.type === "user" ||
            message.type === "result" ||
            (message.type === "system" &&
              (message.subtype === "task_started" || message.subtype === "task_progress"))
          ) {
            yield* keepWarm?.stop ?? Effect.void;
          }
          const liveQuery = Ref.getUnsafe(queryContext);
          if (
            context !== null &&
            context.pendingSteers.size > 0 &&
            liveQuery?.query === input.query
          ) {
            yield* markSteersAccepted(context, message);
          }
          if (
            context === null ||
            context.promptUuid === null ||
            context.promptEcho === "confirmed" ||
            liveQuery?.query !== input.query
          ) {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
            if (
              liveQuery.promptEchoMode === "unknown" ||
              liveQuery.promptEchoMode === "acknowledged"
            ) {
              liveQuery.promptEchoMode =
                message.type !== "result" && context.gatedFramesBeforeEcho === 0
                  ? "early"
                  : "result_only";
            }
            yield* releaseHeldRootFrames(context);
            yield* handleRoutedSdkMessage(input);
            return;
          }
          const lifecycle = claudePromptLifecycle(message);
          if (lifecycle?.uuid === context.promptUuid) {
            if (liveQuery.promptEchoMode === "unknown") {
              liveQuery.promptEchoMode = "acknowledged";
            }
            if (lifecycle.state === "started") {
              context.promptStarted = true;
            }
            // Claude finishes a prompt whose uuid its transcript already
            // holds without starting it, and no turn will ever answer it.
            if (lifecycle.state === "completed" && !context.promptStarted) {
              yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
                providerTurnId: context.providerTurnId,
                promptUuid: context.promptUuid,
              });
              yield* finalizeActiveTurn({
                context,
                status: "failed",
                completedAt: yield* DateTime.now,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "Claude acknowledged the message but never started a turn for it.",
                }),
              });
              return;
            }
          }
          if (!isClaudePromptEchoGatedFrame(message)) {
            // Frames the held turn produced through its own tool uses (a
            // subagent it launched, its task lifecycle) follow that turn;
            // anything else, such as an earlier subagent still streaming,
            // keeps its own owner.
            if (
              context.heldRootFrames.length > 0 &&
              claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
            ) {
              context.heldRootFrames.push(message);
              return;
            }
            yield* handleRoutedSdkMessage(input);
            return;
          }
          context.gatedFramesBeforeEcho += 1;
          if (
            message.type === "result" &&
            isClaudeResultForOtherTurn({
              message,
              promptUuid: context.promptUuid,
              steerUuids: context.steerUuids,
              promptEchoMode: liveQuery.promptEchoMode,
            })
          ) {
            const held = context.heldRootFrames.splice(0);
            // The prompt's own turn follows, so echo timing is learned from it alone.
            context.gatedFramesBeforeEcho = 0;
            if (message.num_turns === 0) {
              // Lifecycle debris, not a turn: any held output stays held for
              // its real owner.
              context.heldRootFrames.push(...held);
              yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                uuid: message.uuid,
              });
              return;
            }
            if (liveQuery.promptEchoMode === "early") {
              // The held turn ran before this prompt's turn, which still
              // follows on the same stream.
              yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                heldFrames: held.length,
              });
              for (const frame of [...held, message]) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  message: frame,
                });
              }
              return;
            }
            // Its output already streamed into this turn, so only its result
            // stays out: settling here would end the turn before its prompt
            // runs. The prompt's own turn ends it with an echoing result.
            if (isClaudeTaskNotificationOriginResult(message)) {
              context.pendingCommandWake = false;
              // This turn showed the wake, so no offer will name its work.
              yield* clearWakeReports(liveQuery.nativeThreadId);
            }
            yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
              providerTurnId: context.providerTurnId,
              origin: message.origin?.kind,
              num_turns: message.num_turns,
              uuid: message.uuid,
            });
            return;
          }
          if (liveQuery.promptEchoMode !== "early") {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (message.type !== "result") {
            context.heldRootFrames.push(message);
            return;
          }
          // A result from no other turn (an interrupt, a startup failure)
          // settles the prompt's turn.
          yield* releaseHeldRootFrames(context);
          yield* handleRoutedSdkMessage(input);
        });

        /** Closes the card of a request that Claude no longer waits for. */
        const closeWithdrawnRequest = Effect.fnUntraced(function* ({
          node,
          request,
          turnItem,
        }: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>) {
          const completedAt = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: CLAUDE_PROVIDER,
            runtimeRequest: { ...request, status: "cancelled", resolvedAt: completedAt },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: { ...node, status: "cancelled", completedAt },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: { ...turnItem, status: "cancelled", completedAt, updatedAt: completedAt },
          });
        });

        /**
         * The turn a request from Claude is shown in, or null when it has none. A background
         * subagent outlives its lead's turn, so it asks through the turn that settled last. A turn
         * Claude starts by itself can ask before its run has opened here, and waits for that run.
         */
        const turnForRequest = Effect.fnUntraced(function* (
          fromSubagent: boolean,
          signal: AbortSignal,
        ) {
          const active = yield* Ref.get(activeTurn);
          const live = yield* Ref.get(queryContext);
          if (active !== null || live === null || isOverviewThreadId(input.threadId)) return active;
          if (fromSubagent) return settledTurnByNativeThread.get(live.nativeThreadId) ?? null;
          const opened = yield* Deferred.make<ActiveClaudeTurnContext>();
          requestsAwaitingTurn.add(opened);
          return yield* Deferred.await(opened).pipe(
            Effect.raceFirst(abortedClaudeRequest(signal, null)),
            Effect.raceFirst(Deferred.await(live.closed).pipe(Effect.as(null))),
            Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.succeed(null) }),
            Effect.ensuring(Effect.sync(() => requestsAwaitingTurn.delete(opened))),
          );
        });

        /** Shows a question card and waits for its answers; empty when Claude withdrew the question. */
        const askUser = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeRequestId: string;
          readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
          readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
          readonly signal: AbortSignal;
        }) {
          const artifacts = yield* buildApprovalRequestArtifacts({
            context: input.context,
            nativeItemId: input.nativeRequestId,
            nativeRequestId: input.nativeRequestId,
            ...(input.parentNodeId === undefined ? {} : { parentNodeId: input.parentNodeId }),
            requestKind: "user_input",
            questions: input.questions,
          });
          const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "user_input",
              requestId: artifacts.request.id,
              answers,
            });
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: CLAUDE_PROVIDER,
            runtimeRequest: artifacts.request,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
          const answered = yield* awaitClaudeUserInputAnswers(answers, input.signal).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );
          if (!(yield* Deferred.isDone(answers))) yield* closeWithdrawnRequest(artifacts);
          return answered;
        });

        const canUseToolEffect = Effect.fn("ClaudeAdapterV2.canUseTool")(function* (
          toolName: Parameters<CanUseTool>[0],
          toolInput: Parameters<CanUseTool>[1],
          callbackOptions: Parameters<CanUseTool>[2],
          source: "tool" | "dialog" = "tool",
        ) {
          const { agentID } = callbackOptions;
          const context = yield* turnForRequest(agentID !== undefined, callbackOptions.signal);
          if (context === null) {
            return {
              behavior: "deny",
              message: "Claude V2 adapter has no active turn for this tool request.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const nativeRequestId = callbackOptions.toolUseID;
          const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
          // While root output awaits its prompt echo, the tool's streamed
          // frames are held and may belong to a queued wake turn, so the
          // callback must not attach anything to the pending prompt turn:
          // the held tool_use frame starts the tool (and projects an
          // ExitPlanMode plan) in whichever run it is released to.
          const heldForEcho = context.heldRootFrames.length > 0;
          const parentToolUseId =
            agentID === undefined
              ? null
              : ((yield* Ref.get(sessionSubagentsByTaskId)).get(agentID)?.runToolUseId ?? null);
          // A control dialog has no tool result to close a pending tool call.
          // A subagent not seen yet starts the call with its own frame.
          const startToolCall =
            source === "tool" &&
            toolName !== "Agent" &&
            (agentID === undefined || parentToolUseId !== null);
          if (toolName === "Agent") {
            rememberClaudeSubagentLaunch(
              subagentModelCatalog,
              context,
              pendingSubagentLaunchesByToolUseId,
              nativeRequestId,
              nativeToolInput,
              parentToolUseId,
            );
          } else if (source === "tool" && agentID !== undefined && parentToolUseId === null) {
            const key = toolCallKey(
              claudeSubagentIds(context, agentID).childThreadId,
              nativeRequestId,
            );
            earlySubagentRequests.set(key, { toolName, toolInput: nativeToolInput });
            if (earlySubagentRequests.size > PENDING_CLAUDE_SUBAGENT_FRAME_CAP)
              earlySubagentRequests.delete(earlySubagentRequests.keys().next().value!);
          } else if (startToolCall && !heldForEcho) {
            yield* ensureToolCallStarted({
              context,
              nativeItemId: nativeRequestId,
              toolName,
              toolInput: nativeToolInput,
              parentToolUseId,
            });
          }

          if (
            heldForEcho &&
            toolName !== "ExitPlanMode" &&
            (toolName === "AskUserQuestion" || requiresClaudeApproval(context))
          ) {
            // The SDK blocks on the answer, and the prompt echo cannot arrive
            // until the held turn goes on, so the request is raised now and
            // the held output goes with it to the pending prompt turn, as it
            // did before this turn was held. ExitPlanMode is answered at once
            // below, so its frames stay held.
            yield* releaseHeldRootFrames(context);
            if (startToolCall) {
              yield* ensureToolCallStarted({
                context,
                nativeItemId: nativeRequestId,
                toolName,
                toolInput: nativeToolInput,
                parentToolUseId,
              });
            }
          }

          if (toolName === "AskUserQuestion") {
            const asked = claudeUserInputQuestions(nativeToolInput);
            // Claude's own dialogs take only their options: a typed answer would count as none.
            const resolvedAnswers = yield* askUser({
              context,
              nativeRequestId,
              ...(source === "dialog" ? { parentNodeId: context.input.rootNodeId } : {}),
              questions:
                source === "dialog"
                  ? asked.map((question) => ({ ...question, allowCustomAnswer: false }))
                  : asked,
              signal: callbackOptions.signal,
            });
            return callbackOptions.signal.aborted
              ? ({
                  behavior: "deny",
                  message: "User cancelled tool execution.",
                } satisfies PermissionResult)
              : ({
                  behavior: "allow",
                  updatedInput: {
                    questions: toolInput.questions,
                    answers: claudeSdkUserInputAnswers(resolvedAnswers, toolInput.questions),
                  },
                  toolUseID: callbackOptions.toolUseID,
                } satisfies PermissionResult);
          }

          if (toolName === "ExitPlanMode") {
            const markdown = claudeProposedPlan(nativeToolInput);
            // Defer only while the tool_use frame itself is still held, so
            // the plan is published when that frame is handled; otherwise
            // publish now. Claude is told the plan was captured either way.
            if (markdown !== null && heldToolUseIds(context).has(nativeRequestId)) {
              heldProposedPlansByToolUseId.set(nativeRequestId, markdown);
            } else if (markdown !== null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: nativeRequestId,
                kind: "proposed_plan",
                markdown,
              });
            }
            return {
              behavior: "deny",
              message: CLAUDE_PLAN_CAPTURED,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (!requiresClaudeApproval(context)) {
            return {
              behavior: "allow",
              updatedInput: toolInput,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const requestKind = providerRequestKindFromClaudeTool(toolName);
          const prompt = claudeApprovalPrompt(
            toolName,
            toolInput,
            callbackOptions.title ?? callbackOptions.description,
            callbackOptions.decisionReason,
          );
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            nativeItemId: nativeRequestId,
            nativeRequestId,
            parentToolUseId,
            requestKind,
            prompt,
          });
          const decision = yield* Deferred.make<ProviderApprovalDecision, never>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "approval",
              requestId: artifacts.request.id,
              requestKind,
              decision,
            });
            return updated;
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: artifacts.request,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          const resolvedDecision = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );

          if (!(yield* Deferred.isDone(decision))) yield* closeWithdrawnRequest(artifacts);

          return permissionResultFromDecision({
            toolName,
            decision: resolvedDecision,
            toolInput,
            toolUseID: callbackOptions.toolUseID,
            ...(callbackOptions.suggestions === undefined
              ? {}
              : { suggestions: callbackOptions.suggestions }),
          });
        });

        const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
          runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

        const onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]> = (
          request,
          callbackOptions,
        ) =>
          runPromise(
            Effect.gen(function* () {
              if (request.dialogKind !== "resume_return") {
                return { behavior: "cancelled" as const };
              }
              const ageMinutes =
                typeof request.payload.sessionAgeMinutes === "number" &&
                Number.isFinite(request.payload.sessionAgeMinutes)
                  ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
                  : 0;
              const estimatedTokens =
                typeof request.payload.estimatedTokens === "number" &&
                Number.isFinite(request.payload.estimatedTokens)
                  ? Math.max(0, Math.floor(request.payload.estimatedTokens))
                  : 0;
              const question = formatClaudeResumeCompactionQuestion({
                ageMinutes,
                estimatedTokens,
              });
              const result = yield* canUseToolEffect(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      header: "Resume session",
                      question,
                      options: [
                        // First, so it is also what a question nobody answers comes to.
                        {
                          label: "Keep full history",
                          description: "Resume without changing the conversation.",
                        },
                        {
                          label: "Compact and continue",
                          description: "Resume with a summary and use fewer tokens.",
                        },
                        {
                          label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
                          description: "Keep full history and skip future resume prompts.",
                        },
                      ],
                      multiSelect: false,
                    },
                  ],
                },
                {
                  signal: callbackOptions.signal,
                  requestId: callbackOptions.requestId,
                  toolUseID: request.toolUseID ?? callbackOptions.requestId,
                },
                "dialog",
              );
              if (result.behavior !== "allow") return { behavior: "cancelled" as const };
              const answers =
                result.updatedInput === undefined
                  ? undefined
                  : Reflect.get(result.updatedInput, "answers");
              const selection =
                typeof answers === "object" && answers !== null
                  ? Reflect.get(answers, question)
                  : undefined;
              return {
                behavior: "completed" as const,
                result:
                  selection === "Compact and continue"
                    ? ("compact" as const)
                    : selection === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER
                      ? ("never" as const)
                      : ("continue" as const),
              };
            }),
          );

        const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
          request,
          { signal, requestId },
        ) =>
          runPromise(
            Effect.gen(function* () {
              // The request does not name a subagent; only one can ask between turns.
              const fromSubagent = [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].some(
                (subagent) => subagent.task.status === "running",
              );
              const context = yield* turnForRequest(fromSubagent, signal);
              if (context === null) return { action: "cancel" as const };
              // As for a tool's question: the held output goes with the request.
              if (context.heldRootFrames.length > 0) yield* releaseHeldRootFrames(context);
              let cards = 0;
              const answer = yield* answerMcpElicitation(
                {
                  serverName: request.serverName,
                  message: request.message,
                  url: request.mode === "url" ? (request.url ?? "") : undefined,
                  requestedSchema: request.requestedSchema,
                },
                (questions) =>
                  askUser({
                    context,
                    nativeRequestId: `elicitation:${requestId}:${++cards}`,
                    parentNodeId: context.input.rootNodeId,
                    questions,
                    signal,
                  }).pipe(Effect.map((answers) => (signal.aborted ? null : answers))),
              );
              return { ...answer };
            }),
          );

        /**
         * Programs the agent started and left running, such as a dev server, go on when the chat
         * moves to another Claude process. Not for Stop and undo, which end them.
         */
        const handOverPrograms = (live: ClaudeLiveQueryContext) =>
          live.query.scopeUnit === undefined || agentScope.handOver === undefined
            ? Effect.void
            : agentScope.handOver({
                unit: live.query.scopeUnit,
                threadId: input.threadId,
                instanceId: adapterOptions.instanceId,
                turnBeganAt: live.openedAt,
              });

        // Work the live process still runs. A subagent whose completion is
        // already buffered is done: the buffer outlives the process.
        const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
        ) {
          if (live.sessionCronStarts().size > 0) return true;
          if (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              live.nativeThreadId,
            ).size > 0
          ) {
            return true;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              subagent.task.status === "running" &&
              !live.subagentsFromEarlierProcesses.has(subagent) &&
              !buffered.some(
                (message) =>
                  message.type === "system" &&
                  message.subtype === "task_notification" &&
                  message.task_id === taskId,
              )
            ) {
              return true;
            }
          }
          return false;
        });

        const withLiveQueryControlDeadline =
          (live: ClaudeLiveQueryContext, method: string) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Effect.gen(function* () {
                    // The CLI may have applied part of the change. Retire it
                    // rather than trusting its model or permission state.
                    live.stopping = true;
                    const owned = yield* Ref.modify(queryContext, (current) =>
                      current === live ? [true, null] : [false, current],
                    );
                    yield* Effect.gen(function* () {
                      yield* live.query.close.pipe(Effect.ignore);
                      if (owned) {
                        yield* finalizeActiveTurnAfterQueryExit(live);
                        yield* endSubagentCallsOfClosedQuery(live.nativeThreadId, "interrupted");
                      }
                    }).pipe(Effect.timeoutOption("10 seconds"));
                    yield* Deferred.succeed(live.closed, undefined);
                    return yield* queryRunnerError(
                      new Error(`Claude did not answer ${method} within 10 seconds.`),
                      method,
                    );
                  }),
              }),
            );

        // Only a local command that changes the window needs the answer before it ends.
        // Ordinary prompts never wait for this control request.
        const refreshContextLimits = (live: ClaudeLiveQueryContext, wait = false) => {
          const { contextLimits } = live.query;
          if (!contextLimits) return Effect.undefined;
          const asked = {};
          live.contextLimitsAsked = asked;
          const refresh = contextLimits.pipe(
            Effect.map((limits) => {
              if (!limits || live.contextLimitsAsked !== asked || live.stopping) return undefined;
              live.contextLimits = limits;
              return limits;
            }),
          );
          return wait ? refresh : refresh.pipe(Effect.forkIn(sessionScope), Effect.as(undefined));
        };

        const openQueryUnlocked = Effect.fnUntraced(function* (
          turnInput: ClaudeQueryOpenInput,
          nativeThreadId: string,
        ) {
          if (turnInput.idle !== true) yield* keepWarm?.stop ?? Effect.void;
          const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
          const mcpOverrides = claudeMcpQueryOverrides({
            mcpSession: yield* mcpSessions.read(turnInput.threadId),
            readOnlySandbox:
              sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
            ...(queryPolicy.allowedTools === undefined
              ? {}
              : { allowedTools: queryPolicy.allowedTools }),
          });
          const queryPolicyKey = claudeEffectiveQueryPolicyKey(queryPolicy, mcpOverrides);
          // A running process needs T3's current credential. The user's servers and skills can wait.
          const t3McpServer = mcpOverrides.mcpServers?.["t3-code"];
          const backgroundWorkPolicyKey = claudeEffectiveQueryPolicyKey(queryPolicy, {
            ...(mcpOverrides.allowedTools && { allowedTools: mcpOverrides.allowedTools }),
            ...(t3McpServer && { mcpServers: { "t3-code": t3McpServer } }),
          });
          const isSubagent = turnInput.appThread.lineage.relationshipToParent === "subagent";
          const subagentsEnabled = yield* SubagentsEnabled;
          // The options below name the session's thread; the key must too.
          const instructionsKeyNow = () =>
            claudeInstructionSettingsKey({
              threadId: input.threadId,
              subagentsEnabled,
              isSubagent,
              hasT3Mcp: mcpOverrides.mcpServers?.["t3-code"] !== undefined,
            });
          const instructionsKey = instructionsKeyNow();
          const compiledSelection = compileClaudeModelSelection(turnInput.modelSelection);
          const resumeSessionAt = yield* getNativeConversationHeadId(
            canonicalProviderThread(turnInput.providerThread),
          );
          const existing = yield* Ref.get(queryContext);
          // A continuation prompts nothing: it drains output the live process
          // already produced, so it keeps that process whatever its selection.
          if (
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            turnInput.message !== undefined &&
            isClaudeProviderContinuationTurn({ message: turnInput.message })
          ) {
            return existing;
          }
          // A CLI older than a model can run it with a small context window
          // (2.1.319 held Fable 5.2 at 200K). So once an update has replaced
          // this process's CLI, a model other than the one it started with
          // moves to the new CLI: at the change, or at the first later turn
          // that would not end background work.
          const startsUpdatedProgram =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            existing.startedWithApiModelId !== compiledSelection.apiModelId &&
            claudeProgramWasReplaced(existing.program, readProgram()) &&
            !(yield* liveProcessRunsBackgroundWork(existing));
          // New instructions, MCP servers or skill switches need a new process,
          // which re-reads the whole prompt cache. A process running background
          // work keeps the old ones; the first turn after that work ends
          // replaces it.
          const waitsForBackgroundWork =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            existing.backgroundWorkPolicyKey === backgroundWorkPolicyKey &&
            (existing.queryPolicyKey !== queryPolicyKey ||
              existing.instructionsKey !== instructionsKey) &&
            (yield* liveProcessRunsBackgroundWork(existing));
          const keepsPolicy =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            (waitsForBackgroundWork ||
              (existing.queryPolicyKey === queryPolicyKey &&
                existing.instructionsKey === instructionsKey));
          // Model, effort, ultracode and fast mode change on the live process.
          // A restart would kill its background agents and shells.
          if (
            !startsUpdatedProgram &&
            existing !== null &&
            keepsPolicy &&
            !existing.stopping &&
            existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
            canApplyClaudeSelectionLive(existing.selection, compiledSelection)
          ) {
            const live = existing;
            // An effort change keeps the launcher's model. A failed partial update must resend both.
            yield* (
              live.selection.queryIdentity === "" ||
              live.selection.apiModelId !== compiledSelection.apiModelId
                ? live.query.setModel(compiledSelection.apiModelId)
                : Effect.void
            ).pipe(
              Effect.andThen(
                live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(compiledSelection)),
              ),
              withLiveQueryControlDeadline(live, "setModel/applyFlagSettings"),
              // A partial change leaves the process state unknown. A blank
              // identity matches no selection, so the next turn sends both again.
              Effect.tapError(() =>
                Effect.sync(() => {
                  live.selection = { ...live.selection, queryIdentity: "" };
                }),
              ),
            );
            live.selection = compiledSelection;
            live.contextLimits = undefined;
            yield* refreshContextLimits(live);
          }
          if (
            !startsUpdatedProgram &&
            existing !== null &&
            !existing.stopping &&
            (yield* Ref.get(queryContext)) === existing &&
            keepsPolicy &&
            existing.selection.queryIdentity === compiledSelection.queryIdentity
          ) {
            // Claude can switch its own mode mid-session (EnterPlanMode), and
            // a denied ExitPlanMode leaves it there. Put the live process back
            // in the thread's mode before the next prompt.
            if (existing.permissionMode !== existing.openedPermissionMode) {
              yield* existing.query
                .setPermissionMode(existing.openedPermissionMode)
                .pipe(withLiveQueryControlDeadline(existing, "setPermissionMode"));
              existing.permissionMode = existing.openedPermissionMode;
            }
            if (!existing.stopping && (yield* Ref.get(queryContext)) === existing) return existing;
          }

          // Background agents and shells run inside the CLI process, so a
          // new selection would kill them and lose their results. Refuse until
          // they finish or the user presses Stop, which closes the process.
          // Another native thread on this session is one the app thread has
          // left (Claude sessions serve one app thread), so it is replaced.
          if (
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            (yield* liveProcessRunsBackgroundWork(existing))
          ) {
            return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
          }

          // openQuery owns one live process. Closing it for another native
          // thread kills that sibling's CLI; it can never emit a roster clear,
          // so drop its process-scoped Waiting/wake state immediately. Closing
          // for the same native thread leaves a non-authoritative roster until
          // the replacement open succeeds or fails below.
          const closedExistingNativeThreadId = existing !== null ? existing.nativeThreadId : null;
          if (existing !== null) {
            const wasStopping = existing.stopping;
            existing.stopping = true;
            if (!wasStopping) yield* handOverPrograms(existing);
            yield* existing.query.close.pipe(Effect.ignore);
            if (existing.nativeThreadId !== nativeThreadId) {
              yield* clearWakeStateForNativeThread(existing.nativeThreadId);
              yield* resetBackgroundTaskStateForNativeThreadProcess(existing.nativeThreadId, {
                status: "idle",
              });
            }
          }

          const openedWithResume = openedNativeThreads.has(nativeThreadId);
          // openedNativeThreads is per session instance and is lost when the
          // provider session is idle-released. A prior turn on this native id
          // requires resume; sessionId would fail with "already in use".
          // A fresh-session fallback keeps provider-thread history but binds
          // a new native id, which must be created before it can be resumed.
          const hasPersistedProviderTurn =
            turnInput.nativeThreadHasTurns ?? (turnInput.providerTurnOrdinal ?? 1) > 1;
          const shouldResume =
            resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
          const threadEnvironment = yield* prepareChatEnvironment({
            instanceId: adapterOptions.instanceId,
            driver: CLAUDE_PROVIDER,
            threadId: input.threadId,
            environment: yield* launchEnvironment,
            model: turnInput.modelSelection.model,
          }).pipe(Effect.provideService(Scope.Scope, sessionScope));
          taskOutputRoots = claudeTaskOutputRoots(threadEnvironment, path);
          taskOutputCwd = turnInput.runtimePolicy.cwd;
          const sharedSkillsDir = yield* prepareClaudeSharedSkillsDirectory({
            homeDir: threadEnvironment.HOME?.trim() || (yield* HostProcess.HomeDirectory),
            stateDir: path.dirname(attachmentsDir),
            cwd: turnInput.runtimePolicy.cwd,
            settings: adapterOptions.settings,
            environment: threadEnvironment,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => undefined),
          );
          const resumesTakenOver = shouldResume && (yield* takesOverChats);
          // Read with the options, no yield between: the stored key describes
          // the text this process really got, even if settings changed while
          // the launch was being prepared.
          const launchedInstructionsKey = instructionsKeyNow();
          const threadQueryOptions = makeClaudeQueryOptions({
            isSubagent,
            subagentsEnabled,
            modelSelection: turnInput.modelSelection,
            nativeThreadId: currentNativeSessionId(nativeThreadId),
            threadId: input.threadId,
            title: turnInput.appThread.title,
            resume: shouldResume,
            takesOverChats: resumesTakenOver,
            ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            cwd: turnInput.runtimePolicy.cwd,
            attachmentsDir,
            settings: adapterOptions.settings,
            environment: threadEnvironment,
            ...(sharedSkillsDir === undefined ? {} : { sharedSkillsDir }),
            tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
            ...(mcpOverrides.sdkSettings === undefined
              ? {}
              : { sdkSettings: mcpOverrides.sdkSettings }),
            ...(mcpOverrides.allowedTools === undefined
              ? {}
              : { allowedTools: mcpOverrides.allowedTools }),
            ...(mcpOverrides.mcpServers === undefined
              ? {}
              : { mcpServers: mcpOverrides.mcpServers }),
            permissionMode: queryPolicy.permissionMode,
            canUseTool,
            onUserDialog,
            supportedDialogKinds: ["resume_return"],
            onElicitation,
          });
          const queryOptions = yield* withClaudeCommandsOnFirstUse(
            isOverviewThreadId(input.threadId)
              ? overviewClaudeQueryOptions(threadQueryOptions)
              : threadQueryOptions,
            yield* mcpSessions.read(turnInput.threadId),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          // Read before the CLI starts, so an update during startup counts too.
          const program = readProgram();
          // CronCreate and /loop jobs belong to this CLI process. Stop reports a full snapshot.
          let sessionCronStarts = new Map<string, number>();
          const timerPrompts = new Set<string>();
          const timers: ClaudeTimerProcess | undefined = input.timers?.open({
            threadId: input.threadId,
            resumes: shouldResume,
            nowMs: yield* Clock.currentTimeMillis,
          });
          const report = (crons: Readonly<NonNullable<StopHookInput["session_crons"]>>) => {
            const now = clock.currentTimeMillisUnsafe();
            timers?.report(claudeTimers(crons, timerPrompts, now));
            sessionCronStarts = new Map(
              crons.map(({ id }) => [id, sessionCronStarts.get(id) ?? now]),
            );
          };
          let restored = shouldResume ? timers?.beginRestore?.() : undefined;
          const onInitialize = (response: unknown) => {
            if (!restored) return;
            restored(clock.currentTimeMillisUnsafe());
            restored = undefined;
            const crons = field(field(response, "work_in_flight"), "session_cron_list");
            if (isSessionCrons(crons)) report(crons);
          };
          const onStop: HookCallback = (event) => {
            if (event.hook_event_name === "Stop" && event.session_crons !== undefined) {
              restored = undefined;
              report(event.session_crons);
              if (timers?.saved) return runPromise(Effect.as(timers.saved, {}));
            }
            return Promise.resolve({});
          };
          // A crash can come before the next Stop snapshot. Only count successful deletions
          // and native scheduler fires, never a regular prompt with the same text.
          const onTimer: HookCallback = async (event) => {
            if (!timers) return {};
            if (event.hook_event_name === "PostToolUse" && event.tool_name === "CronDelete") {
              const id = text(field(event.tool_input, "id"));
              if (!id) return {};
              timers.deleted?.(id);
              sessionCronStarts.delete(id);
            } else if (event.hook_event_name === "UserPromptSubmit") {
              if (event.source === "loop_wakeup") timers.stopWakeup();
              else if (event.source === "schedule_wakeup")
                timers.fired?.(event.prompt, clock.currentTimeMillisUnsafe());
              else {
                // Only a new prompt revives a forgotten process; an old native wake-up must not.
                timers.used?.();
                return {};
              }
            } else return {};
            if (timers.saved) await runPromise(timers.saved);
            return {};
          };
          const querySession = yield* queryRunner
            .open({
              ...(restored ? { onInitialize } : {}),
              threadId: turnInput.threadId,
              providerSessionId: input.providerSessionId,
              options: {
                ...queryOptions,
                hooks: {
                  ...queryOptions.hooks,
                  Stop: [...(queryOptions.hooks?.Stop ?? []), { hooks: [onStop] }],
                  ...(timers
                    ? {
                        PostToolUse: [
                          ...(queryOptions.hooks?.PostToolUse ?? []),
                          { matcher: "^CronDelete$", hooks: [onTimer] },
                        ],
                        UserPromptSubmit: [
                          ...(queryOptions.hooks?.UserPromptSubmit ?? []),
                          { hooks: [onTimer] },
                        ],
                      }
                    : {}),
                },
              },
            })
            .pipe(
              Effect.onError(() => Effect.sync(() => timers?.closed())),
              // An interrupted open leaves the old process just as dead.
              Effect.onError(() =>
                // Same-native-thread replacement: the old process is already
                // dead, so its process-scoped roster is not authoritative.
                // First-ever failed open (no prior live query) must not invent
                // native-session reset events.
                closedExistingNativeThreadId === nativeThreadId
                  ? Effect.gen(function* () {
                      yield* clearWakeStateForNativeThread(nativeThreadId);
                      yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                        status: "idle",
                      });
                    })
                  : Effect.void,
              ),
            );
          if (shouldResume) openedNativeThreads.add(nativeThreadId);
          // Level is per CLI process: reset Waiting roster and wake
          // eligibility whenever this native thread's process starts or is
          // replaced. Membership repopulates on the next snapshot/edge.
          // openQuery only runs from startTurn after ProviderTurnStartService
          // marked the provider thread active, and before activeTurn is set.
          // Buffered local_bash task_notification classification is preserved
          // across this reset (see resetBackgroundTaskStateForNativeThreadProcess).
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: turnInput.idle === true ? "idle" : "active",
          });
          const closed = yield* Deferred.make<void, never>();

          const context: ClaudeLiveQueryContext = {
            options: queryOptions,
            nativeThreadId,
            query: querySession,
            queryPolicyKey,
            backgroundWorkPolicyKey,
            instructionsKey: launchedInstructionsKey,
            selection: compiledSelection,
            program,
            startedWithApiModelId: compiledSelection.apiModelId,
            closed,
            openedAt: yield* Clock.currentTimeMillis,
            lastTurn: null,
            promptEchoMode: "unknown",
            openedPermissionMode: queryOptions.permissionMode,
            permissionMode: queryOptions.permissionMode,
            sessionCronStarts: () => sessionCronStarts,
            timers,
            timerPrompts,
            stopping: false,
            subagentsFromEarlierProcesses: new Set(
              [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
                (subagent) => subagent.task.status === "running",
              ),
            ),
            hasSkillHooks: false,
          };
          yield* Ref.set(queryContext, context);
          yield* refreshContextLimits(context);
          // Claude watches a page it published for as long as this process lives. That is no
          // work: shown as a subagent, it would keep the chat working for good.
          const pageWatchers = new Set<string>();
          const isPageWatcher = (message: SDKMessage) => {
            if (message.type !== "system") return false;
            if (message.subtype === "task_started") {
              if (message.task_type !== "monitor_ws" || message.ambient !== true) return false;
              pageWatchers.add(message.task_id);
              return true;
            }
            return (
              (message.subtype === "task_progress" ||
                message.subtype === "task_updated" ||
                message.subtype === "task_notification") &&
              pageWatchers.has(message.task_id)
            );
          };
          let initialized = false;
          const handleWholeMessage = Effect.fnUntraced(function* (message: SDKMessage) {
            if (isPageWatcher(message)) return;
            // Claude reports lost writes on exit, after the last result. The run subscriber
            // has already left, so persist the warning through the session without a wake.
            if (message.type === "system" && field(message, "subtype") === "session_writes_lost") {
              const turn = context.lastTurn;
              const lost = field(message, "lost");
              if (!turn || !Array.isArray(lost) || Ref.getUnsafe(queryContext) !== context) return;
              const history = lost.includes("transcript");
              const settings = lost.includes("global_config");
              if (!history && !settings) return;
              // /clear starts a new session in the same process. Earlier losses can be
              // reported at exit even when the current transcript is complete.
              const ids = field(message, "transcript_session_ids");
              const previousOnly =
                history &&
                Array.isArray(ids) &&
                ids.length > 0 &&
                !ids.includes(message.session_id);
              const what = [
                ...(settings ? ["its settings"] : []),
                ...(history
                  ? [previousOnly ? "some messages from an earlier session" : "some messages"]
                  : []),
              ].join(" and ");
              const contextWarning =
                history && !previousOnly ? " It may lose context when you resume." : "";
              const code = field(message, "error_code");
              const advice =
                code === "ENOSPC" || code === "EDQUOT" ? " Free disk space before continuing." : "";
              yield* emitClaudeNotice(
                turn,
                `session-writes-lost:${turn.providerTurnId}`,
                `Claude couldn’t save ${what}.${contextWarning}${advice}`,
                true,
              );
              return;
            }
            if (
              shouldResume &&
              !context.stopping &&
              message.type === "result" &&
              message.num_turns === 0 &&
              isClaudeConversationNotFoundResult(message) &&
              (yield* Ref.get(queryContext)) === context
            ) {
              missingConversation.set(input.threadId, currentNativeSessionId(nativeThreadId));
            }
            if (
              !context.stopping &&
              ((message.type === "system" && message.subtype === "init") ||
                message.type === "user" ||
                message.type === "assistant" ||
                (message.type === "result" && message.num_turns > 0)) &&
              !openedNativeThreads.has(nativeThreadId) &&
              (yield* Ref.get(queryContext)) === context
            ) {
              missingConversation.delete(input.threadId);
              openedNativeThreads.add(nativeThreadId);
            }
            if (message.type === "system" && message.subtype === "init") {
              initialized = true;
              yield* adoptNativeSession(context, turnInput.providerThread, message.session_id);
              // Claude settles its compaction point with the first prompt (1M tokens before it,
              // 400k after, by Claude's own choice), and /autocompact moves it later.
              const turn = context.lastTurn;
              const changedWindow =
                turn !== null && /^\s*\/autocompact(?:\s|$)/u.test(turn.input.message.text);
              const limits = yield* refreshContextLimits(context, changedWindow);
              // /autocompact has no model response. Keep the measured size, without charging
              // the previous request's input or output to this turn again.
              const usage = turn?.input.providerThread.contextUsage;
              if (changedWindow && usage && limits && (yield* Ref.get(activeTurn)) === turn) {
                yield* Deferred.succeed(turn.compactionPrepareClosed, undefined);
                yield* publishContextUsage(turn, {
                  usedTokens: usage.usedTokens,
                  maxTokens: limits.maxTokens,
                  updatedAt: DateTime.formatIso(yield* DateTime.now),
                });
              }
            }
            // It lets some full chats grow instead of compacting them, and takes that back when it
            // does compact.
            if (
              message.type === "system" &&
              (message.subtype === "compact_boundary" ||
                Reflect.get(message, "tag") === "auto_compact_window")
            ) {
              yield* refreshContextLimits(
                context,
                message.subtype === "compact_boundary" &&
                  message.compact_metadata.trigger === "manual",
              );
            }
            if (
              message.type === "system" &&
              (message.subtype === "init" || message.subtype === "status") &&
              message.permissionMode !== undefined
            ) {
              context.permissionMode = message.permissionMode;
            }
            // Deduplicate only at SDK ingress. A held start or outcome must still
            // reach the continuation that drains it from the wake buffer.
            if (
              message.type === "system" &&
              (message.subtype === "task_started" || message.subtype === "task_notification") &&
              Ref.getUnsafe(queryContext) === context &&
              replayedToolFrame(message.subtype, message.uuid, message.task_id)
            )
              return;
            yield* handleSdkMessage({ query: querySession, message });
          });
          const handleMessage = (message: SDKMessage, arrivedAt: DateTime.Utc) =>
            sdkMessageLock.withPermit(
              Effect.suspend(() => {
                // A streamed word tells nothing about the conversation or its permissions.
                if (message.type === "stream_event") {
                  streamedFrame = message;
                  streamedFrameArrivedAt = arrivedAt;
                  return handleSdkMessage({ query: querySession, message });
                }
                return handleWholeMessage(message);
              }),
            );
          yield* querySession.messages.pipe(
            Stream.runForEachArray(
              Effect.fnUntraced(function* (messages) {
                // Held or buffered frames are handled later; time them as they arrived.
                const arrivedAt = yield* ProviderAdapter.utcNow;
                for (const message of messages) {
                  if (message.type === "stream_event") continue;
                  claudeFrameArrivals.set(message, arrivedAt);
                  wakeFrameQueries.set(message, querySession);
                }
                for (const message of messages) yield* handleMessage(message, arrivedAt);
              }),
            ),
            Effect.exit,
            Effect.flatMap(
              Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
                if (exit._tag === "Failure") context.endedWith = Cause.squash(exit.cause);
                // Output held for a prompt echo that never came still
                // belongs to the turn this stream ended in. A replaced
                // query's exit must not touch the next query's turn.
                const heldContext = yield* Ref.get(activeTurn);
                if (
                  (yield* Ref.get(queryContext))?.query === querySession &&
                  heldContext !== null &&
                  heldContext.heldRootFrames.length > 0
                ) {
                  yield* releaseHeldRootFrames(heldContext);
                }
                const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
                  current?.query === querySession ? [true, null] : [false, current],
                );
                if (ownsLiveQuery) {
                  if (!context.stopping && (!shouldResume || initialized))
                    conversationToRecheck = currentNativeSessionId(nativeThreadId);
                  yield* finalizeActiveTurnAfterQueryExit(
                    context,
                    exit._tag === "Failure" ? exit.cause : undefined,
                  );
                  yield* endSubagentCallsOfClosedQuery(
                    context.nativeThreadId,
                    context.stopping ? "interrupted" : "failed",
                  );
                }
              }),
            ),
            Effect.ensuring(Effect.sync(() => timers?.closed())),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
            // A plain prompt can attach immediately. Observe an already closed stream first.
            Effect.forkIn(sessionScope, { startImmediately: true }),
          );
          return context;
        });
        const openQuery = (turnInput: ClaudeQueryOpenInput, nativeThreadId: string) =>
          queryOpenLock.withPermits(1)(openQueryUnlocked(turnInput, nativeThreadId));

        const startTurn = Effect.fn("ClaudeAdapterV2.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
            yield* keepWarm?.stop ?? Effect.void;
            latestModelRequest = undefined;
            const startedAt = yield* DateTime.now;
            const nativeThreadId = yield* getRoutingNativeThreadId(turnInput.providerThread);
            const nativeTurnId = `turn:${turnInput.attemptId}`;
            // Fresh for every offer: Claude acks a prompt whose uuid its
            // transcript already holds without running a turn, and a session
            // can outlive this database (or be resumed from a copy of it), so
            // a uuid derived from run ids can repeat.
            const promptUuid = isClaudeProviderContinuationTurn(turnInput)
              ? null
              : yield* newPromptUuid();
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CLAUDE_PROVIDER,
              nativeTurnId,
            });
            const providerTurnOrdinal = turnInput.providerTurnOrdinal;
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
              });
            }
            yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
              const updated = new Map(current);
              updated.set(nativeThreadId, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              return updated;
            });
            yield* rememberProviderThread(turnInput.providerThread);
            if (!goalsByNativeThread.has(nativeThreadId)) {
              goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
            }
            const context: ActiveClaudeTurnContext = {
              compactionPrepareClosed: yield* Deferred.make<void>(),
              input: turnInput,
              nativeThreadId,
              nativeTurnId,
              nativeMessageCursor: null,
              hasRootAssistantMessage: false,
              providerTurnId,
              providerTurnOrdinal,
              startedAt,
              generation: makeClaudeGeneration(startedAt),
              compaction: null,
              itemOrdinals: new Map(),
              planIds: new Map(),
              assistant: {
                fallbackText: "",
                fallbackNativeItemId: `assistant:${turnInput.runId}`,
                emittedNativeItemIds: new Set(),
                lastReply: undefined,
                replies: new Map(),
                retractedSinceLastReply: false,
                writing: null,
              },
              reasoning: {
                messageId: null,
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                lastThinking: null,
                snapshots: new Set(),
                blocks: new Map(),
              },
              streamUsage: null,
              toolCalls: new Map(),
              ignoredTaskIds: new Set(),
              announcedUsageLimits: new Set(),
              latestAssistantError: undefined,
              rejectedRateLimitTypes: new Set(),
              rateLimitResetTimes: new Map(),
              rateLimitWindowIds: new Map(),
              pendingSteers: new Map(),
              steerUuids: new Set(),
              acceptedSteer: false,
              steeredSegmentUsage: [],
              subagentsByTaskId: new Map(),
              subagentsByToolUseId: new Map(),
              subagentNodesByTaskId: new Map(),
              promptUuid,
              promptQueued: false,
              promptEcho: isClaudeProviderContinuationTurn(turnInput) ? "confirmed" : "pending",
              promptStarted: false,
              gatedFramesBeforeEcho: 0,
              heldRootFrames: [],
            };
            // Continuation turns attach to the wake output the CLI already
            // produced instead of prompting it again: drain the buffered wake
            // messages into this turn and let any still-streaming messages
            // follow live. The continuation prompt text never reaches the CLI.
            // Refuse an unusable image before starting a Claude process for it.
            const unsupportedImage = turnInput.message.attachments.find(
              (attachment) =>
                attachment.type !== "file" && !isSupportedClaudeImageMimeType(attachment.mimeType),
            );
            if (promptUuid !== null && unsupportedImage !== undefined) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Unsupported Claude image attachment type '${unsupportedImage.mimeType}'`,
              });
            }
            const querySession = yield* openQuery(turnInput, nativeThreadId);
            const overviewContextVersion = querySession.overviewContextVersion;
            if (!pdfBudgets.has(nativeThreadId)) {
              // Older sessions did not record retained attachments. Keep their
              // existing native-image allowance rather than disabling images.
              const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
              pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
            }
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(nativeThreadId)!,
              persistAttachmentBudget(nativeThreadId),
            );
            const userMessage =
              promptUuid === null
                ? null
                : yield* makeClaudeUserMessageWithAttachments({
                    text: applyClaudePromptEffortPrefix(
                      overviewPromptText(turnInput, querySession.overviewStatus),
                      compileClaudeModelSelection(turnInput.modelSelection).promptEffort,
                    ),
                    request: claudeRequestText(turnInput.message),
                    attachments: turnInput.message.attachments,
                    attachmentsDir,
                    fileSystem,
                    pdfReservation,
                    skillNames: userInvocableSkillNames(
                      turnInput.runtimePolicy.cwd,
                      querySession.options,
                      hookSkills,
                    ),
                    uuid: promptUuid,
                  });
            if (
              !(yield* backgroundCompactionEnabled) ||
              (querySession.query.claimBackgroundCompaction !== undefined &&
                !(yield* querySession.query.claimBackgroundCompaction))
            ) {
              yield* Deferred.succeed(context.compactionPrepareClosed, undefined);
            }
            const attachTurn = Effect.gen(function* () {
              // Set before claiming: a query that exits after the claim finalizes
              // this turn; one that already exited would leave it running forever.
              context.input = {
                ...context.input,
                providerThread: canonicalProviderThread(context.input.providerThread),
              };
              yield* Ref.set(activeTurn, context);
              const attached = yield* Ref.modify(queryContext, (current) => {
                if (current?.query !== querySession.query || querySession.stopping) {
                  return [false, current];
                }
                if (
                  querySession.lastTurn === null &&
                  userMessage !== null &&
                  querySession.query.checkLogin
                ) {
                  context.checkStartupLogin = querySession.query.checkLogin;
                }
                querySession.lastTurn = context;
                return [true, current];
              });
              if (!attached) {
                yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: QUERY_ENDED_BEFORE_TURN,
                  ...(querySession.endedWith === undefined
                    ? {}
                    : { cause: querySession.endedWith }),
                });
              }
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: providerTurnPayload({
                  context,
                  status: "running",
                  completedAt: null,
                }),
              });
              // A run takes requests only once it knows this turn.
              for (const waiting of requestsAwaitingTurn) yield* Deferred.succeed(waiting, context);
            });
            if (userMessage !== null) {
              yield* attachTurn;
              // A user turn that races a wake leaves the buffer alone: the
              // continuation run the worker queued behind this run drains it
              // afterwards with correct attribution.
              // Counted only here, so a turn that failed to start does not age reports.
              yield* startUserTurnForWakeReports(nativeThreadId);
              if (querySession.stopping || (yield* Ref.get(queryContext)) !== querySession) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: QUERY_ENDED_BEFORE_TURN,
                });
              }
              const queued = () => {
                context.promptQueued = true;
                pdfReservation.commit();
              };
              const command = claudeCommandName(userMessage);
              if (command !== undefined) {
                if (!hookSkills.has(command)) {
                  yield* userInvocableSkillNames(
                    turnInput.runtimePolicy.cwd,
                    querySession.options,
                    hookSkills,
                  );
                }
                if (hookSkills.has(command)) querySession.hasSkillHooks = true;
              }
              turnInput.onPromptOffer?.();
              yield* Effect.uninterruptibleMask((restore) =>
                restore(querySession.query.offer(userMessage, queued)).pipe(
                  Effect.tap(() => Effect.sync(queued)),
                ),
              );
              if (isOverviewThreadId(turnInput.threadId)) {
                if (
                  isSlashCommand(turnInput.message.text) ||
                  querySession.overviewContextVersion !== overviewContextVersion
                ) {
                  delete querySession.overviewStatus;
                } else {
                  const status = turnInput.appContext?.find(
                    (entry) => entry.key === OVERVIEW_STATUS_CONTEXT_KEY,
                  );
                  if (status === undefined) delete querySession.overviewStatus;
                  else querySession.overviewStatus = status.text;
                }
              }
              return;
            }
            // Transcript reads suspend replay. Hold live SDK frames until the whole
            // buffer has been applied so starts, completions and the root result stay ordered.
            yield* sdkMessageLock.withPermits(1)(
              Effect.gen(function* () {
                // Live frames can finish while this continuation waits for the permit.
                yield* attachTurn;
                // Exit and interrupt cleanup can run during transcript reads.
                // Keep pending outcomes visible until replay applies them.
                const buffer = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
                const drained = buffer?.messages ?? [];
                yield* Ref.update(requestedContinuations, (current) => {
                  const updated = new Map(current);
                  updated.delete(nativeThreadId);
                  return updated;
                });
                if (drained.length === 0) {
                  // Spurious continuation (buffer already lost with a recycled
                  // session, or a duplicate request): settle immediately instead
                  // of leaving a run waiting on a prompt that was never sent.
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  return;
                }
                // Always start at init. Only the result can tell us whether this was the
                // empty turn Claude takes from its queue after answering a handed-over report.
                if (
                  handbackWakeStarts.has(drained[0]!) &&
                  (drained.length === 1 || (drained.length === 2 && drained[1]?.type === "result"))
                )
                  context.followsHandback = true;
                // Replay any result message last: a result finalizes the turn, and
                // replaying it before the rest would drop them back into the wake
                // buffer and request another continuation.
                const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
                const tailResult = drained[lastResultIndex];
                // Claude started another turn after its last result: that result
                // answers an earlier one, and the run stays open for the newer turn.
                const newerTurnRunning =
                  tailResult?.type === "result" &&
                  !tailResult.is_error &&
                  terminalStatusFromResult(tailResult) === "completed" &&
                  drained.slice(lastResultIndex + 1).some(isClaudeTurnStartMessage);
                const opaqueReplayTombstones = taskIdSetForNativeThread(
                  yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
                  nativeThreadId,
                );
                const hasOpaqueTaskNotification = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    opaqueReplayTombstones.has(entry.task_id),
                );
                // Claude begins no turn for a workflow that was stopped.
                const subagents = yield* Ref.get(sessionSubagentsByTaskId);
                const hasStoppedWorkflow = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    entry.status === "stopped" &&
                    subagents.get(entry.task_id)?.task.workflow !== undefined,
                );
                for (const entry of drained) {
                  if (
                    !(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)
                  ) {
                    continue;
                  }
                  if (entry.type !== "result") {
                    yield* handleSdkMessage({ query: querySession.query, message: entry });
                  } else if (entry === tailResult && newerTurnRunning) {
                    context.steeredSegmentUsage.push(entry.usage);
                  }
                  yield* Ref.update(wakeBuffers, (current) => {
                    const buffered = current.get(nativeThreadId);
                    if (buffered === undefined) return current;
                    const index = buffered.messages.indexOf(entry);
                    if (index === -1) return current;
                    // An idle handler may requeue this same frame for the next continuation.
                    const messages = [
                      ...buffered.messages.slice(0, index),
                      ...buffered.messages.slice(index + 1),
                    ];
                    const next = new Map(current);
                    if (messages.length === 0) next.delete(nativeThreadId);
                    else next.set(nativeThreadId, { ...buffered, messages });
                    return next;
                  });
                }
                if (tailResult !== undefined && !newerTurnRunning) {
                  yield* handleSdkMessage({ query: querySession.query, message: tailResult });
                  return;
                }
                // A drained `init` means Claude began the wake turn, so its output
                // may still be on the way: stay open for it.
                const nativeWakeFrames = drained.filter(
                  (entry) =>
                    entry.type === "user" ||
                    entry.type === "assistant" ||
                    isClaudeTurnStartMessage(entry),
                );
                if (
                  buffer?.absorbed === true ||
                  ((hasOpaqueTaskNotification || hasStoppedWorkflow) &&
                    nativeWakeFrames.length === 0)
                ) {
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                } else if (
                  nativeWakeFrames.length > 0 &&
                  !nativeWakeFrames.some(
                    (entry) => wakeFrameQueries.get(entry) === querySession.query,
                  )
                ) {
                  // A replacement CLI can replay an incomplete wake, but it
                  // cannot produce that wake's missing result.
                  yield* finalizeActiveTurn({
                    context,
                    status: "failed",
                    completedAt: yield* DateTime.now,
                    failure: makeProviderFailure({ class: "transport_error" }),
                  });
                }
              }),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CLAUDE_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                    // Both failures occur before Claude receives this prompt.
                    ...((isProtocolError(cause) && cause.detail === QUERY_ENDED_BEFORE_TURN) ||
                    (isClaudeAgentSdkQueryRunnerError(cause) &&
                      (cause.method === "offer/closed" ||
                        isClaudeMcpRegistrationTimeoutError(cause.cause)))
                      ? { refusedBeforePrompt: true }
                      : {}),
                  }),
              ),
            ),
        );

        const interruptTurn = Effect.fn("ClaudeAdapterV2.interruptTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
            yield* keepWarm?.stop ?? Effect.void;
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const requestedId = turnInput.providerThread.nativeThreadRef?.nativeId;
            const nativeThreadId = requestedId == null ? null : routingNativeThreadId(requestedId);
            if (turnInput.cancelsWakes === true) input.timers?.forget(input.threadId);
            if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
              // Stop after the turn settled. With no CLI process of this
              // native thread left, nothing it started is still running: its
              // roster is not authoritative any more, and the orchestrator
              // settles the items the thread still shows.
              if (nativeThreadId === null) return;
              if (existing === null || existing.nativeThreadId !== nativeThreadId) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
                return;
              }
              // The background shells belong to the CLI process, so closing
              // its query is what stops them.
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              // A turn started while the close was pending may have opened a
              // replacement process. Its Waiting and wake state are its own.
              const current = yield* Ref.get(queryContext);
              if (current === null || current.query === existing.query) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
              }
              return;
            }
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            yield* Ref.update(interruptedTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            yield* existing.query.interrupt.pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
            yield* existing.query.close.pipe(Effect.ignore);
            const closed = yield* Deferred.await(existing.closed).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            // No run will show the output still kept for one, and the next wake must ask for its own.
            const forgetCancelledWakes = Effect.gen(function* () {
              const current = yield* Ref.get(queryContext);
              if (turnInput.cancelsWakes === true && (current === null || current === existing))
                yield* clearWakeStateForNativeThread(existing.nativeThreadId);
            });
            if (Option.isSome(closed)) {
              return yield* forgetCancelledWakes;
            }

            const completedAt = yield* DateTime.now;
            yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
            const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
              current?.query === existing.query ? [true, null] : [false, current],
            );
            if (ownedLiveQuery) {
              existing.stopping = true;
              yield* finalizeActiveTurnAfterQueryExit(existing);
              yield* endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
            } else {
              // The stream may already be finalizing while another process starts.
              yield* finalizeActiveTurn({
                context: currentTurn,
                status: "interrupted",
                completedAt,
              });
            }
            yield* Deferred.succeed(existing.closed, undefined);
            yield* forgetCancelledWakes;
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: CLAUDE_PROVIDER,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        );

        const steerTurn = Effect.fn("ClaudeAdapterV2.steerTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
            const handBack = new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
            });
            const existing = yield* Ref.get(queryContext);
            if (existing === null) {
              return yield* handBack;
            }
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* handBack;
            }
            const steerUuid = yield* newPromptUuid();
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(existing.nativeThreadId) ??
                makeClaudeAttachmentBudget({
                  pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
                  bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
                }),
              persistAttachmentBudget(existing.nativeThreadId),
            );
            const userMessage = yield* makeClaudeUserMessageWithAttachments({
              text: applyClaudePromptEffortPrefix(
                turnInput.message.text,
                compileClaudeModelSelection(currentTurn.input.modelSelection).promptEffort,
              ),
              request: claudeRequestText(turnInput.message),
              attachments: turnInput.message.attachments,
              // Native boundary delivery waits for the current action, without aborting tools.
              uuid: steerUuid,
              priority: "next",
              attachmentsDir,
              fileSystem,
              pdfReservation,
              skillNames: userInvocableSkillNames(
                currentTurn.input.runtimePolicy.cwd,
                existing.options,
                hookSkills,
              ),
            });
            const steerCommand = claudeCommandName(userMessage);
            if (steerCommand !== undefined && !hookSkills.has(steerCommand)) {
              yield* userInvocableSkillNames(
                currentTurn.input.runtimePolicy.cwd,
                existing.options,
                hookSkills,
              );
            }
            const accepted = () => {
              currentTurn.acceptedSteer = true;
              pdfReservation.commit();
            };
            const messageId = turnInput.message.messageId;
            // The turn can end while the message is prepared. A steer offered
            // then would start a new turn the orchestrator never asked for, so
            // the steer fails and the orchestrator starts the follow-up turn.
            // Check, register and send in one scheduler step: the turn must not
            // end between them.
            const send = Effect.gen(function* () {
              if (
                (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
                (yield* Ref.get(queryContext)) !== existing
              ) {
                return yield* handBack;
              }
              // The result can arrive before offer returns.
              currentTurn.steerUuids.add(steerUuid);
              currentTurn.pendingSteers.set(steerUuid, {
                messageId,
                liveQuery: existing,
                pdfReservation,
              });
              yield* emitSteerStatus(currentTurn, messageId, "pending");
              if (steerCommand !== undefined && hookSkills.has(steerCommand)) {
                existing.hasSkillHooks = true;
              }
              yield* existing.query
                .offer(userMessage, accepted)
                .pipe(
                  Effect.mapError((cause) => (cause.method === "offer/closed" ? handBack : cause)),
                );
            }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY));
            yield* Effect.uninterruptibleMask((restore) =>
              restore(send).pipe(Effect.tap(() => Effect.sync(accepted))),
            ).pipe(
              Effect.onError(() => {
                currentTurn.steerUuids.delete(steerUuid);
                return currentTurn.pendingSteers.delete(steerUuid)
                  ? emitSteerStatus(currentTurn, messageId, "declined").pipe(
                      Effect.andThen(finishHeldResult(currentTurn)),
                    )
                  : Effect.void;
              }),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerRunUnsupportedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          yield* keepWarm?.stop ?? Effect.void;
          const existing = yield* Ref.get(queryContext);
          if (existing !== null) {
            existing.stopping = true;
            yield* existing.query.close.pipe(Effect.orDie);
          }
          yield* Effect.yieldNow;
          yield* queryRunner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (
          nativeThreadId: string,
          options?: { readonly keepsPrograms?: boolean },
        ) {
          yield* keepWarm?.stop ?? Effect.void;
          const existing = yield* Ref.get(queryContext);
          if (existing === null || existing.nativeThreadId !== nativeThreadId) {
            return;
          }

          const wasStopping = existing.stopping;
          existing.stopping = true;
          if (options?.keepsPrograms && !wasStopping) yield* handOverPrograms(existing);
          yield* existing.query.close.pipe(Effect.ignore);
          const closed = yield* Deferred.await(existing.closed).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isSome(closed)) {
            return;
          }

          yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
            providerSessionId: input.providerSessionId,
            nativeThreadId,
          });
          // Once ownership is dropped here, the old stream's exit skips the
          // subagent's open calls, so they end now.
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === existing.query ? [true, null] : [false, current],
          );
          if (ownedLiveQuery) {
            yield* finalizeActiveTurnAfterQueryExit(existing);
            yield* endSubagentCallsOfClosedQuery(nativeThreadId, "interrupted");
          }
          yield* Deferred.succeed(existing.closed, undefined);
        });
        // Keep an exit barrier independent of queryContext: a stopped or failed
        // query may already have dropped its context before session release. It ends only with
        // the program: whoever closes the session has a time limit and can ask again later.
        yield* Effect.addFinalizer(
          () =>
            queryRunner
              .awaitProcessExit?.(input.providerSessionId)
              .pipe(Effect.retry(Schedule.spaced("1 second")), Effect.orDie) ?? Effect.void,
        );
        yield* Effect.addFinalizer(() => closeSession());

        const findClaudeTranscript = Effect.fnUntraced(function* (
          nativeThreadId: string,
          check: "path" | "message" | "history",
        ) {
          const configuredDir = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
          const projectsDir = path.join(
            configuredDir.length > 0
              ? path.resolve(session.cwd, configuredDir)
              : path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
          let found: string | undefined;
          const projects = yield* fileSystem
            .readDirectory(projectsDir)
            .pipe(
              Effect.catch((error) =>
                error.reason._tag === "NotFound"
                  ? Effect.succeed<ReadonlyArray<string>>([])
                  : Effect.fail(error),
              ),
            );
          // Claude names a project's folder after its cwd, but hashes long ones and resolves links,
          // and a chat that moved left its file in another. With many worktrees there are thousands.
          const ownProject = session.cwd.replace(/[^a-zA-Z0-9]/g, "-");
          for (const project of projects.includes(ownProject)
            ? [ownProject, ...projects.filter((name) => name !== ownProject)]
            : projects) {
            const transcriptPath = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
            if (!(yield* fileSystem.exists(transcriptPath))) continue;
            if (check === "path") return { path: transcriptPath, status: "present" as const };
            const conversationLine = yield* fileSystem
              .stream(transcriptPath)
              .pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.filter(claudeConversationLine(nativeThreadId, check === "history")),
                Stream.runHead,
              );
            if (Option.isSome(conversationLine))
              return { path: transcriptPath, status: "present" as const };
            found = transcriptPath;
          }
          return { path: found, status: found ? ("incomplete" as const) : ("missing" as const) };
        });
        const claudeTranscriptStatus = (id: string, hasTurns: boolean) =>
          findClaudeTranscript(id, hasTurns ? "history" : "message").pipe(
            Effect.map((entry) => entry.status),
          );
        const locateClaudeTranscript = (id: string) =>
          findClaudeTranscript(id, "path").pipe(Effect.map((entry) => entry.path));
        // Claude deletes chats after 30 days and says so only when it is started on one. Asked before
        // the prompt, the chat goes on from its messages here instead of losing the next one.
        const claudeLostConversation = Effect.fnUntraced(
          function* (nativeThreadId: string, modelSelection: ModelSelection, cwd: string | null) {
            const { extraArgs, ...options } = makeClaudeQueryOptions({
              modelSelection,
              nativeThreadId,
              resume: true,
              takesOverChats: yield* takesOverChats,
              cwd,
              settings: adapterOptions.settings,
              environment: yield* launchEnvironment,
              tools: [],
              permissionMode: "dontAsk",
            });
            const { "mcp-config": _mcpConfig, ...askArgs } = extraArgs ?? {};
            const query = yield* Effect.acquireRelease(
              queryRunner.open({
                threadId: input.threadId,
                providerSessionId: input.providerSessionId,
                untracked: true,
                options: {
                  ...options,
                  extraArgs: askArgs,
                  strictMcpConfig: true,
                  env: { ...options.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
                  settings: { disableAllHooks: true },
                },
              }),
              (opened) => opened.close.pipe(Effect.ignore),
            );
            return yield* Effect.raceFirst(
              query.messages.pipe(
                Stream.filter(isClaudeConversationNotFoundResult),
                Stream.runHead,
                Effect.map(Option.isSome),
              ),
              // It answers nothing before it has loaded the conversation. No answer can also mean
              // that it just ended, with its reason still on the way.
              (query.contextLimits ?? Effect.undefined).pipe(
                Effect.flatMap((limits) => (limits ? Effect.void : Effect.sleep("1 second"))),
                Effect.as(false),
              ),
            );
          },
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: CLAUDE_LOST_CONVERSATION_TIMEOUT,
            orElse: () => Effect.succeed(false),
          }),
          Effect.orElseSucceed(() => false),
        );

        const readTranscriptTail = (transcriptPath: string, maxBytes: number, keepLast = false) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* fileSystem.open(transcriptPath, { flag: "r" });
              const size = Number((yield* handle.stat).size);
              // Include one byte before a cut so the first split piece is empty when
              // the window starts on a line boundary, or the partial line otherwise.
              const cut = size > maxBytes;
              const start = cut ? size - maxBytes - 1 : 0;
              yield* handle.seek(BigInt(start), "start");
              const bytes = yield* handle.readAlloc(size - start);
              if (Option.isNone(bytes) || (keepLast && bytes.value.length !== size - start))
                return [];
              const lines = new TextDecoder().decode(bytes.value).split("\n");
              // The last piece is empty or a line Claude is still writing.
              if (!keepLast) lines.pop();
              if (cut) lines.shift();
              return lines;
            }),
          );

        // A copy takes minutes at most; one this old belonged to a server that was killed.
        const removeLeftCopyHomes = Effect.fnUntraced(
          function* (projectDir: string) {
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            for (const name of yield* fileSystem.readDirectory(projectDir)) {
              if (!name.startsWith(CLAUDE_COPY_HOME)) continue;
              const home = path.join(projectDir, name);
              const { mtime, type } = yield* fileSystem.stat(home);
              if (type !== "Directory" || Option.isNone(mtime)) continue;
              if (now - mtime.value.getTime() < 24 * 60 * 60_000) continue;
              yield* fileSystem.remove(home, { recursive: true, force: true });
            }
          },
          Effect.ignore({ log: "Debug" }),
        );

        const recordedSteersAtStop = Effect.fnUntraced(
          function* (nativeThreadId: string) {
            // `/clear` moves the conversation to a new session, and its transcript with it.
            const transcriptPath = yield* locateClaudeTranscript(
              currentNativeSessionId(nativeThreadId),
            );
            if (transcriptPath === undefined) return [];
            const lines = yield* readTranscriptTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES);
            const recorded: string[] = [];
            for (const line of lines) {
              if (!line.includes("absorbed_mid_turn")) continue;
              const entry = decodeClaudeAbsorbedSteer(line);
              if (Option.isSome(entry)) recorded.push(entry.value.commandUuid);
            }
            return recorded;
          },
          // Opening a file can be uninterruptible. Bound the join, not the I/O cleanup,
          // so a stalled mount cannot hold Stop or the next turn open.
          (lookup) =>
            lookup.pipe(
              Effect.forkDetach,
              Effect.flatMap((read) =>
                Fiber.join(read).pipe(
                  Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(read)))),
                  Effect.timeout("500 millis"),
                ),
              ),
              Effect.orElseSucceed(() => []),
            ),
        );

        // The CLI owns this schedule. A daily cron can be silent for a full idle window.
        const hasSessionCrons = Ref.get(queryContext).pipe(
          Effect.map((live) => (live?.sessionCronStarts().size ?? 0) > 0),
        );
        // Untraced: the run's event stream calls this once per provider event.
        const hasPendingBackgroundWorkForThread = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
          options?: { readonly includeSubagents?: boolean },
        ) {
          const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (requestedNativeThreadId === undefined || requestedNativeThreadId === null) {
            return false;
          }
          const nativeThreadId = routingNativeThreadId(requestedNativeThreadId);
          if (options?.includeSubagents) {
            const live = yield* Ref.get(queryContext);
            if (
              live?.nativeThreadId === nativeThreadId &&
              !live.stopping &&
              (yield* liveProcessRunsBackgroundWork(live))
            )
              return true;
          }
          return (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).size > 0
          );
        });

        // Long sessions reach hundreds of MB, so a transcript is streamed and never held whole.
        const readTranscript = Effect.fn("ClaudeAdapterV2.readTranscript")(function* (
          nativeThreadId: string,
          options?: ClaudeTranscriptReadOptions & { readonly maxBytes?: number },
        ) {
          const transcriptPath = yield* locateClaudeTranscript(nativeThreadId);
          if (transcriptPath === undefined) return undefined;
          const { size } = yield* fileSystem.stat(transcriptPath);
          if (size > (options?.maxBytes ?? CLAUDE_TRANSCRIPT_MAX_BYTES)) return undefined;
          const reader = claudeTranscriptReader(options);
          yield* fileSystem
            .stream(transcriptPath)
            .pipe(Stream.runForEach((chunk) => Effect.sync(() => reader.push(chunk))));
          return { path: transcriptPath, ...reader.end() };
        });

        const transcriptDigest = (transcriptPath: string) =>
          fileSystem.stream(transcriptPath).pipe(
            Stream.runFold(
              () => NodeCrypto.createHash("sha256"),
              (hash, chunk) => hash.update(chunk),
            ),
            Effect.map((hash) => hash.digest("hex")),
          );

        // Rewrites the copy through a sibling file, so a failure leaves the copy as it was.
        const detachCopyTasks = Effect.fn("ClaudeAdapterV2.detachCopyTasks")(function* (
          copyPath: string,
          sourceSessionId: string,
        ) {
          const nextPath = `${copyPath}.${yield* newPromptUuid()}.tmp`;
          let changed = false;
          let output: Array<Uint8Array> = [];
          const detach = (bytes: Uint8Array) => {
            const line = new TextDecoder().decode(bytes);
            const detached = detachClaudeCompactionTask(line, sourceSessionId);
            if (detached === line) return bytes;
            changed = true;
            return Buffer.from(detached);
          };
          const lines = claudeTranscriptLines((bytes) => output.push(detach(bytes), NEWLINE));
          const write = (file: FileSystem.File) =>
            Effect.suspend(() => {
              const bytes = Buffer.concat(output);
              output = [];
              return file.writeAll(bytes);
            });
          const { mode } = yield* fileSystem.stat(copyPath);
          yield* Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const file = yield* fileSystem.open(nextPath, { flag: "wx", mode: mode & 0o777 });
                yield* fileSystem.stream(copyPath).pipe(
                  Stream.runForEach((chunk) => {
                    lines.push(chunk);
                    return write(file);
                  }),
                );
                output.push(detach(lines.end()));
                yield* write(file);
              }),
            );
            if (changed) yield* fileSystem.rename(nextPath, copyPath);
          }).pipe(
            Effect.ensuring(fileSystem.remove(nextPath, { force: true }).pipe(Effect.ignore)),
          );
        });

        // A background compaction moves the thread to a copy whose entries have new ids, so a
        // cursor recorded before it names the source's entry; find the copy of it.
        const resolveCopiedCursor: (
          nativeThreadId: string,
          cursor: string,
          visited?: ReadonlySet<string>,
        ) => Effect.Effect<string | undefined> = Effect.fn("ClaudeAdapterV2.resolveCopiedCursor")(
          function* (nativeThreadId: string, cursor: string, visited = new Set<string>()) {
            if (visited.has(nativeThreadId)) return undefined;
            const seen = new Set(visited).add(nativeThreadId);
            const transcript = yield* readTranscript(nativeThreadId);
            if (transcript === undefined) return undefined;
            const found = claudeCursorInTranscript(transcript.entries, cursor);
            if (found.uuid !== undefined) return found.uuid;
            for (const source of found.sources) {
              const sourceCursor = yield* resolveCopiedCursor(source, cursor, seen);
              const copy =
                sourceCursor === undefined
                  ? undefined
                  : claudeCopyOf(transcript.entries, source, sourceCursor);
              if (copy !== undefined) return copy;
            }
            return undefined;
          },
          Effect.orElseSucceed(() => undefined),
        );

        /** The last answer, or message of any kind, the session held before the first of these turns. */
        const cursorBeforeTurns = Effect.fn("ClaudeAdapterV2.cursorBeforeTurns")(
          function* (
            nativeThreadId: string,
            turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
            kind: "answer" | "message",
          ) {
            const started = turns.flatMap((turn) =>
              turn.startedAt === null ? [] : [DateTime.toEpochMillis(turn.startedAt)],
            );
            if (started.length === 0) return undefined;
            const transcript = yield* readTranscript(nativeThreadId, { live: true });
            return claudeCursorBefore(transcript?.entries, Math.min(...started), kind);
          },
          Effect.orElseSucceed(() => undefined),
        );

        const discardPreparedCompaction = Effect.fn("ClaudeAdapterV2.discardPreparedCompaction")(
          function* (prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction) {
            if (prepared.nativeThreadId === prepared.sourceNativeThreadId) return;
            const copy = yield* readTranscript(prepared.nativeThreadId);
            if (!copy || !isUnusedClaudeCompaction(copy.entries, prepared.cutPoint)) return;
            yield* fileSystem.remove(copy.path);
            yield* fileSystem.remove(copy.path.replace(/\.jsonl$/, ""), {
              recursive: true,
              force: true,
            });
          },
          (effect, prepared) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-prepared-compaction-discard-failed", {
                  nativeThreadId: prepared.nativeThreadId,
                  cause,
                }),
              ),
            ),
        );

        const backgroundCompactionError = (detail: string, cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            ...(cause === undefined ? {} : { cause }),
          });

        // A child of the session's scope, so closing the session also ends a copy's process.
        const scopedInSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Scope.fork(sessionScope), (scope) => effect.pipe(Scope.use(scope)));

        // Runs /compact on a fork in its own process, opened like the live one.
        const compactCopy = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          threadId: ThreadId,
          copyNativeThreadId: string,
        ) {
          const {
            sessionId: _sessionId,
            resume: _resume,
            resumeSessionAt: _resumeSessionAt,
            canUseTool: _canUseTool,
            onUserDialog: _onUserDialog,
            supportedDialogKinds: _supportedDialogKinds,
            onElicitation: _onElicitation,
            hooks: _hooks,
            effort: _effort,
            allowDangerouslySkipPermissions: _allowDangerouslySkipPermissions,
            allowedTools: _allowedTools,
            mcpServers: _mcpServers,
            settings,
            extraArgs,
            ...shared
          } = live.options;
          const {
            fastMode: _launchFastMode,
            ultracode: _launchUltracode,
            ...launchSettings
          } = typeof settings === "object" ? settings : {};
          const {
            tools: _toolsFlag,
            allowedTools: _allowedToolsFlag,
            "allowed-tools": _allowedToolsAlias,
            "mcp-config": _mcpConfigFlag,
            "permission-prompt-tool": _permissionPromptTool,
            ...copyArgs
          } = extraArgs ?? {};
          const query = yield* Effect.acquireRelease(
            queryRunner.open({
              threadId,
              providerSessionId: input.providerSessionId,
              untracked: true,
              options: {
                ...shared,
                // An inherited task notification can run before /compact.
                // Its helper process has no tools or app-side permission grants.
                tools: [],
                permissionMode: "dontAsk",
                strictMcpConfig: true,
                env: { ...shared.env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
                extraArgs: copyArgs,
                settings: {
                  ...launchSettings,
                  ...live.selection.settings,
                  disableAllHooks: true,
                  precomputeCompactionEnabled: false,
                },
                model: live.selection.apiModelId,
                ...(live.selection.effort === undefined
                  ? {}
                  : { effort: live.selection.effort as NonNullable<ClaudeQueryOptions["effort"]> }),
                promptSuggestions: false,
                resume: copyNativeThreadId,
              },
            }),
            (opened) => opened.close.pipe(Effect.ignore),
          );
          yield* query.offer(makeClaudeUserMessage({ text: "/compact" }));
          const initial = {
            compacted: false,
            afterTokenCount: undefined as number | undefined,
            tokensAtCut: undefined as number | undefined,
            boundary: false,
            notified: false,
            settled: false,
          };
          const result = yield* query.messages.pipe(
            Stream.scan(
              () => initial,
              (state, message) => {
                if (message.type === "result") {
                  const compacted = message.subtype === "success" && !message.is_error;
                  // A copy that inherits a background job first answers its task notification
                  // in a turn of its own; /compact runs only after that turn's result.
                  const notificationTurn = state.notified && !state.boundary && compacted;
                  return { ...state, compacted, notified: false, settled: !notificationTurn };
                }
                if (message.type === "system" && message.subtype === "task_notification") {
                  return { ...state, notified: true };
                }
                if (message.type === "system" && message.subtype === "compact_boundary") {
                  const count = (tokens: unknown) =>
                    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
                      ? Math.round(tokens)
                      : undefined;
                  return {
                    ...state,
                    compacted: false,
                    boundary: true,
                    afterTokenCount: count(message.compact_metadata.post_tokens),
                    // The copy before /compact is the source at the cut.
                    tokensAtCut: count(message.compact_metadata.pre_tokens),
                  };
                }
                return state;
              },
            ),
            Stream.takeUntil((state) => state.settled),
            Stream.runLast,
          );
          const { compacted, afterTokenCount, tokensAtCut } = Option.getOrElse(
            result,
            () => initial,
          );
          return { compacted, afterTokenCount, tokensAtCut, exited: query.exited };
        }, scopedInSession);

        const prepareCompaction = Effect.fn("ClaudeAdapterV2.prepareCompaction")(
          function* (prepareInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread } = prepareInput;
            const sourceNativeThreadId = yield* getNativeThreadId(providerThread);
            const live = yield* Ref.get(queryContext);
            const threadId = providerThread.appThreadId;
            if (
              threadId === null ||
              providerThread.nativeConversationHeadRef !== null ||
              routingNativeThreadId(sourceNativeThreadId) !== sourceNativeThreadId ||
              currentNativeSessionId(sourceNativeThreadId) !== sourceNativeThreadId ||
              live === null ||
              live.stopping ||
              live.nativeThreadId !== sourceNativeThreadId
            ) {
              return yield* backgroundCompactionError(
                "Claude is not running this session, so it cannot compact a copy of it",
              );
            }
            // Precompute only beside a turn that is still working, at Claude's latest complete cut;
            // the copy is adopted between turns. An idle chat never gets a new /compact process.
            const turn = live.lastTurn;
            const turnStillWorking = Effect.gen(function* () {
              return (
                turn !== null &&
                live.lastTurn === turn &&
                !live.stopping &&
                (yield* Ref.get(queryContext)) === live &&
                (yield* Ref.get(activeTurn)) === turn &&
                !(yield* Deferred.isDone(turn.compactionPrepareClosed))
              );
            });
            if (!(yield* turnStillWorking) || adoptedCompactions.has(sourceNativeThreadId)) {
              return null;
            }
            if (
              !(yield* backgroundCompactionEnabled) ||
              !(yield* permitsClaudePreparation({
                configDir: historyConfigDir(input.runtimePolicy.cwd),
                cwd: input.runtimePolicy.cwd,
                launchSettings: live.options.extraArgs?.["settings"],
                environment: adapterOptions.environment,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ))
            )
              return null;
            if (!(yield* turnStillWorking)) return null;
            const selection = compileClaudeModelSelection(prepareInput.modelSelection);
            if (live.selection.queryIdentity !== selection.queryIdentity) {
              return yield* backgroundCompactionError(
                "Claude runs this session with another model selection than the thread's",
              );
            }
            const source = yield* readTranscript(sourceNativeThreadId, {
              live: true,
              maxBytes: CLAUDE_COMPACTION_MAX_TRANSCRIPT_BYTES,
            });
            if (source === undefined) return null;
            const cutPoint = claudeCompactionCutPoint(source.entries);
            if (cutPoint === undefined) return null;
            const projectDir = path.dirname(source.path);
            const scope = yield* Effect.scope;
            const prepared = yield* Effect.gen(function* () {
              // The SDK reports a copy's id only once it is written, too late for a worker that is
              // stopped. In a Claude home of its own, whatever the worker wrote can be found.
              yield* removeLeftCopyHomes(projectDir);
              const home = path.join(
                projectDir,
                `${CLAUDE_COPY_HOME}${yield* crypto.randomUUIDv4()}`,
              );
              yield* Effect.acquireRelease(fileSystem.makeDirectory(home, { mode: 0o700 }), () =>
                fileSystem
                  .remove(home, { recursive: true, force: true })
                  .pipe(
                    Effect.retry({ times: 1, schedule: Schedule.spaced("1 second") }),
                    Effect.ignore({ log: "Warn" }),
                  ),
              );
              const copyDir = path.join(home, "projects", "c");
              yield* fileSystem.makeDirectory(copyDir, { recursive: true });
              const linkedSource = path.join(copyDir, path.basename(source.path));
              yield* fileSystem
                .symlink(source.path, linkedSource)
                .pipe(Effect.catch(() => fileSystem.link(source.path, linkedSource)));
              const { sessionId } = yield* queryRunner.forkSession({
                sessionId: sourceNativeThreadId,
                options: { upToMessageId: cutPoint, title: CLAUDE_COMPACTION_TITLE },
                configDir: home,
                threadId,
                providerSessionId: input.providerSessionId,
              });
              const copyName = `${sessionId}.jsonl`;
              // Unlike a rename, a link never replaces a file that is already there.
              return yield* Effect.acquireRelease(
                fileSystem
                  .link(path.join(copyDir, copyName), path.join(projectDir, copyName))
                  .pipe(Effect.as({ nativeThreadId: sessionId, sourceNativeThreadId, cutPoint })),
                (copy, exit) =>
                  Exit.isFailure(exit) ? discardPreparedCompaction(copy) : Effect.void,
              ).pipe(Scope.provide(scope));
            }).pipe(Effect.scoped);
            if (source.backgroundTasks) {
              const copy = yield* readTranscript(prepared.nativeThreadId);
              if (!copy || !isUnusedClaudeCompaction(copy.entries)) {
                return yield* backgroundCompactionError(
                  "Claude could not detach background tasks from the copy",
                );
              }
              yield* detachCopyTasks(copy.path, sourceNativeThreadId);
            }
            // The fork is only a file. A turn that ended meanwhile gets no /compact process.
            if (!(yield* turnStillWorking)) {
              yield* discardPreparedCompaction(prepared);
              return null;
            }
            const compaction = yield* compactCopy(live, threadId, prepared.nativeThreadId).pipe(
              Effect.timeout(CLAUDE_BACKGROUND_COMPACTION_TIMEOUT),
            );
            if (!compaction.compacted) {
              return yield* backgroundCompactionError("Claude did not compact the copy");
            }
            // Closing the SDK stream can return while the CLI is still writing the summary.
            if (compaction.exited !== undefined)
              yield* compaction.exited.pipe(Effect.timeout("10 seconds"));
            // Without its size the copy cannot be shown to fit once the tail is added.
            if (compaction.afterTokenCount === undefined || compaction.tokensAtCut === undefined) {
              return yield* backgroundCompactionError("Claude did not report the copy's size");
            }
            return {
              ...prepared,
              afterTokenCount: compaction.afterTokenCount,
              tokensAtCut: compaction.tokensAtCut,
            };
          },
          (effect) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isProviderAdapterProtocolError(cause)
                  ? cause
                  : backgroundCompactionError(
                      "Claude could not compact a copy of the session",
                      cause,
                    ),
              ),
            ),
        );

        // Claude finds a session's subagents and to-do list by the session's id. Without these
        // files the agent could no longer send its subagents back to work or tick off its list.
        const carryClaudeSessionFiles = Effect.fn("ClaudeAdapterV2.carryClaudeSessionFiles")(
          function* (sourcePath: string, copyPath: string) {
            const directoryOf = (transcript: string) => transcript.replace(/\.jsonl$/, "");
            const from = path.join(directoryOf(sourcePath), "subagents");
            const to = path.join(directoryOf(copyPath), "subagents");
            const names = (yield* fileSystem.exists(from))
              ? yield* fileSystem.readDirectory(from, { recursive: true })
              : [];
            for (const name of names) {
              const file = path.join(from, name);
              const target = path.join(to, name);
              if ((yield* fileSystem.stat(file)).type !== "File") continue;
              if (yield* fileSystem.exists(target)) continue;
              yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
              // Linked, since a long chat's subagents can take up hundreds of megabytes.
              yield* fileSystem
                .link(file, target)
                .pipe(Effect.catch(() => fileSystem.copyFile(file, target)));
            }
            const tasksOf = (transcript: string) =>
              path.join(
                path.dirname(transcript),
                "../../tasks",
                path.basename(directoryOf(transcript)),
              );
            if (yield* fileSystem.exists(tasksOf(sourcePath)))
              yield* fileSystem.copy(tasksOf(sourcePath), tasksOf(copyPath));
          },
        );

        const applyPreparedCompaction = Effect.fn("ClaudeAdapterV2.applyPreparedCompaction")(
          function* (applyInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction;
          }) {
            const { providerThread, prepared } = applyInput;
            const sourceRef = providerThread.nativeThreadRef;
            const source = sourceRef?.nativeId;
            if (
              sourceRef === null ||
              source == null ||
              source !== prepared.sourceNativeThreadId ||
              providerThread.nativeConversationHeadRef !== null ||
              currentNativeSessionId(source) !== source ||
              routingNativeThreadId(source) !== source
            ) {
              return null;
            }
            // Closing the source drops what its process still owes the agent, such as an idle
            // task outcome waiting for its wake turn.
            const sourceBusy = Effect.gen(function* () {
              return (
                (yield* Ref.get(activeTurn)) !== null ||
                (yield* hasSessionCrons) ||
                ((yield* Ref.get(wakeBuffers)).get(source)?.messages.length ?? 0) > 0 ||
                ((yield* Ref.get(wakeEligibleBackgroundTasksByNativeThread)).get(source)?.size ??
                  0) > 0 ||
                (yield* hasPendingBackgroundWorkForThread(providerThread, {
                  includeSubagents: true,
                }))
              );
            });
            if (yield* sourceBusy) return null;
            const copyTranscript = yield* readTranscript(prepared.nativeThreadId, { digest: true });
            if (copyTranscript === undefined || !isUnusedClaudeCompaction(copyTranscript.entries))
              return null;
            const readSource = (live: boolean) =>
              readTranscript(source, { live, keepAfter: prepared.cutPoint });
            const planTail = (
              sourceEntries: ReadonlyArray<object> | undefined,
              newUuid: () => string,
              sourceLive = false,
            ) =>
              claudePreparedCompactionTail({
                source: sourceEntries,
                settledCursor: sourceLive
                  ? null
                  : settledTurnByNativeThread.get(source)?.nativeMessageCursor,
                copy: copyTranscript.entries,
                sourceSessionId: source,
                copySessionId: prepared.nativeThreadId,
                cutPoint: prepared.cutPoint,
                newUuid,
              });
            const openSource = yield* readSource(true);
            if (planTail(openSource?.entries, () => "", true) === undefined) return null;
            if (yield* sourceBusy) return null;
            // A report Claude read during its turn owes no wake turn.
            const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(source);
            for (const taskId of reports?.keys() ?? []) {
              if (!claudeReadTaskReports(openSource?.entries, taskId)) return null;
            }
            // Claude can still be writing the turn's last entries; only an exited process is done.
            const sourceProcess = yield* Ref.get(queryContext);
            yield* closeLiveQueryForNativeThread(source, { keepsPrograms: true });
            if (
              sourceProcess?.nativeThreadId === source &&
              sourceProcess.query.exited !== undefined &&
              Option.isNone(
                yield* sourceProcess.query.exited.pipe(Effect.timeoutOption("10 seconds")),
              )
            ) {
              return null;
            }
            const sourceTranscript = yield* readSource(false);
            if (sourceTranscript === undefined) return null;
            const planned = planTail(sourceTranscript.entries, () => "");
            if (planned === undefined) return null;
            const uuids = yield* Effect.forEach(planned.lines, newPromptUuid);
            let nextUuid = 0;
            const tail = planTail(sourceTranscript.entries, () => uuids[nextUuid++]!);
            if (tail === undefined) return null;
            if ((yield* transcriptDigest(copyTranscript.path)) !== copyTranscript.digest)
              return null;
            yield* carryClaudeSessionFiles(sourceTranscript.path, copyTranscript.path);
            if (tail.lines.length > 0) {
              yield* fileSystem.writeFileString(
                copyTranscript.path,
                `${copyTranscript.endsWithNewline ? "" : "\n"}${tail.lines.join("\n")}\n`,
                { flag: "a" },
              );
            }
            openedNativeThreads.add(prepared.nativeThreadId);
            adoptedCompactions.set(prepared.nativeThreadId, {});
            // The next turn must rename the fork to the thread title.
            const { title: _title, ...nativeMetadata } = providerThread.nativeMetadata ?? {};
            return {
              ...providerThread,
              nativeThreadRef: { ...sourceRef, nativeId: prepared.nativeThreadId },
              nativeMetadata:
                tail.retained !== undefined
                  ? {
                      ...nativeMetadata,
                      claudeAttachmentBudget: claudeRetainedBudget(tail.retained),
                    }
                  : providerThread.nativeMetadata === null
                    ? null
                    : nativeMetadata,
              updatedAt: yield* DateTime.now,
            } satisfies OrchestrationV2ProviderThread;
          },
          (effect, applyInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Could not move Claude provider thread ${applyInput.providerThread.id} to its compacted copy`,
                    cause,
                  }),
              ),
            ),
        );

        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          providerSession: session,
          getModelContextWindow,
          events: Stream.fromQueue(events),
          // Background shells, agents, monitors, and workflows end with the CLI.
          backgroundTasksEndWithProcess: true,
          cancelKeepWarm: Effect.suspend(() => keepWarm?.stop ?? Effect.void),
          keepWarmHoldUntil: Effect.suspend(() => keepWarm?.holdUntil ?? Effect.succeed(null)),
          backgroundJobs: Effect.gen(function* () {
            const jobs = [];
            const live = yield* Ref.get(queryContext);
            for (const startedAtMs of live?.sessionCronStarts().values() ?? [])
              jobs.push({ startedAtMs });
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              for (const task of roster.values())
                jobs.push({ startedAtMs: firstSeen.get(task) ?? null });
            }
            for (const { task } of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (task.status === "running")
                jobs.push({
                  startedAtMs: task.startedAt ? DateTime.toEpochMillis(task.startedAt) : null,
                });
            }
            for (const entry of (yield* Ref.get(wakeBuffers)).values()) {
              if (hasWakeMessages(entry.messages)) jobs.push({ startedAtMs: entry.startedAtMs });
            }
            return jobs;
          }),
          hasLiveBackgroundProcess: hasSessionCrons,
          // Finished background work owes Claude a wake. From waking up to its first answer, only the
          // turn it asked for shows that Claude works.
          releaseOnNetworkChange: Effect.gen(function* () {
            const live = yield* Ref.get(queryContext);
            if (live?.lastTurn?.owesSubagentWake || live?.lastTurn?.pendingCommandWake)
              return false;
            if (
              live &&
              ((yield* Ref.get(wakeReportsByNativeThread)).reports.has(live.nativeThreadId) ||
                ((yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages.length ?? 0) > 0)
            )
              return false;
            return true;
          }),
          hasPendingBackgroundWork: Effect.gen(function* () {
            if (yield* hasSessionCrons) return true;
            // Session capability: any native thread with pending work pins idle.
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (hasWakeMessages(entry.messages)) return true;
            }
            return false;
          }),
          hasPendingBackgroundWorkForThread,
          scopeUnit: Effect.map(Ref.get(queryContext), (live) => live?.query.scopeUnit),
          holdsSkillHooks: Ref.get(queryContext).pipe(
            Effect.flatMap((live) =>
              live !== null && !live.stopping && live.hasSkillHooks
                ? Deferred.isDone(live.closed).pipe(Effect.map((done) => !done))
                : Effect.succeed(false),
            ),
          ),
          ensureThread: Effect.fn("ClaudeAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                now: createdAt,
              });
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          canReuseLoadedThread: (thread) => {
            const id = canonicalProviderThread(thread).nativeThreadRef?.nativeId;
            return (
              id == null ||
              (missingConversation.get(input.threadId) !== id && conversationToRecheck !== id)
            );
          },
          resumeThread: Effect.fn("ClaudeAdapterV2.resumeThread")(
            function* (
              threadInput: Parameters<
                ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
              >[0],
            ) {
              const providerThread = canonicalProviderThread(threadInput.providerThread);
              const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId != null) {
                // A missing local file alone does not prove the CLI cannot resume a normal chat.
                const rejected = missingConversation.get(input.threadId) === nativeThreadId;
                const live =
                  (yield* Ref.get(queryContext))?.nativeThreadId ===
                  routingNativeThreadId(nativeThreadId);
                const transcript =
                  rejected || live
                    ? "unknown"
                    : yield* claudeTranscriptStatus(
                        nativeThreadId,
                        threadInput.hasTurns === true,
                      ).pipe(Effect.orElseSucceed(() => "unknown" as const));
                if (conversationToRecheck === nativeThreadId) conversationToRecheck = undefined;
                // A compacted copy can survive idle release before its first turn.
                // The real transcript is authoritative even without a projected turn.
                if (transcript === "present") openedNativeThreads.add(nativeThreadId);
                if (
                  rejected ||
                  transcript === "incomplete" ||
                  (transcript === "missing" &&
                    (isOverviewThreadId(input.threadId) ||
                      (threadInput.hasTurns === true &&
                        (yield* claudeLostConversation(
                          nativeThreadId,
                          threadInput.modelSelection ?? input.modelSelection,
                          threadInput.runtimePolicy?.cwd ?? session.cwd,
                        )))))
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
              }
              const updatedAt = yield* DateTime.now;
              return {
                ...providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                updatedAt,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          openIdleThread: Effect.fn("ClaudeAdapterV2.openIdleThread")(
            function* (idleInput) {
              const nativeThreadId = yield* getRoutingNativeThreadId(idleInput.providerThread);
              yield* queryOpenLock.withPermits(1)(
                Effect.gen(function* () {
                  // A turn that got here first owns the process, including its selection.
                  if ((yield* Ref.get(activeTurn)) !== null) return;
                  if ((yield* Ref.get(queryContext)) !== null) return;
                  yield* openQueryUnlocked(
                    {
                      ...idleInput,
                      threadId: input.threadId,
                      nativeThreadHasTurns: true,
                      idle: true,
                    },
                    nativeThreadId,
                  );
                }),
              );
            },
            (effect, idleInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: idleInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          reportsPromptOffer: true,
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          compactionRequiresUnpinnedHead: true,
          prepareCompaction,
          applyPreparedCompaction,
          discardPreparedCompaction,
          compactionThreshold: (nativeThreadId) =>
            Ref.get(queryContext).pipe(
              Effect.map((live) =>
                live?.nativeThreadId === nativeThreadId && !live.stopping
                  ? live.contextLimits?.autoCompactThreshold
                  : undefined,
              ),
            ),
          steerTurn,
          stopTask: ({ providerThread, taskId }) =>
            Effect.gen(function* () {
              const liveQuery = yield* Ref.get(queryContext);
              const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              if (
                liveQuery === null ||
                liveQuery.stopping ||
                liveQuery.nativeThreadId !==
                  routingNativeThreadId(providerThread.nativeThreadRef?.nativeId ?? "") ||
                task === undefined ||
                task.task.threadId !== providerThread.appThreadId ||
                task.task.workflow === undefined ||
                task.task.status !== "running" ||
                liveQuery.subagentsFromEarlierProcesses.has(task)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "No running workflow task belongs to this provider thread",
                });
              }
              workflowStopRequestedAt.set(taskId, DateTime.toEpochMillis(yield* DateTime.now));
              yield* liveQuery.query.stopTask(taskId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: "Workflow stop request failed",
                      cause,
                    }),
                ),
                Effect.onError(() => Effect.sync(() => workflowStopRequestedAt.delete(taskId))),
              );
            }),
          backgroundToolCall: ({ providerThread, toolUseId }) =>
            Effect.gen(function* () {
              const liveQuery = yield* Ref.get(queryContext);
              if (
                liveQuery === null ||
                liveQuery.stopping ||
                liveQuery.nativeThreadId !==
                  routingNativeThreadId(providerThread.nativeThreadRef?.nativeId ?? "")
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "No live Claude query belongs to this provider thread",
                });
              }
              // A subagent's row names its task, and Claude knows it by the call that runs it.
              const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(toolUseId);
              return yield* liveQuery.query
                .backgroundTasks(subagent?.runToolUseId ?? toolUseId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Moving the tool call to the background failed",
                        cause,
                      }),
                  ),
                );
            }),
          interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapterV2.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = routingNativeThreadId(
              input.providerThread.nativeThreadRef?.nativeId ?? "",
            );
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              existing.nativeThreadId !== nativeThreadId ||
              existing.subagentsFromEarlierProcesses.has(subagent) ||
              existing.query.stopTask === undefined
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            // It has reported its end and only its own background work still runs, so Claude
            // refuses to stop it.
            const held = heldSubagentOutcomes.get(input.nativeTaskId);
            const context =
              (yield* Ref.get(activeTurn)) ?? settledTurnByNativeThread.get(nativeThreadId);
            if (held !== undefined && context !== undefined) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: input.nativeTaskId,
                workflowFrame: held,
                nativeOutcome: held,
                result: claudeTaskReport(held),
                status: claudeTaskOutcome(held.status),
              });
              return (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId)
                ?.confirmedOutcome;
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterV2SubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: Effect.fn("ClaudeAdapterV2.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                String(requestInput.requestId),
              );
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `No pending Claude runtime request ${requestInput.requestId}.`,
                  }),
                });
              }
              if (pending.type === "user_input") {
                yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  }),
                });
              }
              yield* Deferred.succeed(pending.decision, requestInput.decision);
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CLAUDE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          hasRestartPrompt: ({ providerThread, previousNativeTurnId }) =>
            Effect.gen(function* () {
              // The running turn is published before the SDK takes its prompt. Only the
              // exact previous answer still at the end proves the request is missing.
              const id = providerThread.nativeThreadRef?.nativeId;
              if (
                !id ||
                providerThread.nativeConversationHeadRef !== null ||
                !previousNativeTurnId ||
                isSyntheticClaudeTurnId(previousNativeTurnId)
              )
                return;
              const file = yield* findClaudeTranscript(id, "history");
              if (!file.path || file.status !== "present") return;
              const lines = yield* readTranscriptTail(
                file.path,
                CLAUDE_TRANSCRIPT_TAIL_BYTES,
                true,
              );
              for (let i = lines.length - 1; i >= 0; i--) {
                const line = lines[i]!;
                if (!line.trim()) continue;
                const decoded = decodeClaudeTranscriptLine(line);
                if (Option.isNone(decoded)) return;
                const entry = decoded.value;
                if (entry.type !== "assistant" && entry.type !== "user") continue;
                if (entry.sessionId !== id || entry.isSidechain === true) return;
                return entry.type !== "assistant" || entry.uuid !== previousNativeTurnId;
              }
            }).pipe(
              Effect.timeout("5 seconds"),
              Effect.orElseSucceed(() => undefined),
            ),
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          rollbackThread: Effect.fn("ClaudeAdapterV2.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getRoutingNativeThreadId(rollbackInput.providerThread);
              const live = yield* Ref.get(queryContext);
              if (
                live?.nativeThreadId === nativeThreadId &&
                (yield* liveProcessRunsBackgroundWork(live))
              ) {
                return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
              }
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              input.timers?.forget(input.threadId);
              const now = yield* DateTime.now;

              const canonical = canonicalProviderThread(rollbackInput.providerThread);
              const inherited =
                rollbackInput.target.type === "thread_start"
                  ? yield* cursorBeforeTurns(
                      yield* getNativeThreadId(canonical),
                      rollbackInput.providerThreadTurns,
                      "answer",
                    )
                  : undefined;
              if (rollbackInput.target.type === "thread_start" && inherited === undefined) {
                // Nothing came before the first turn here. The chat keeps its provider thread: a
                // second one would leave the next message with the session being undone.
                return {
                  providerThread: {
                    ...canonical,
                    providerSessionId: input.providerSessionId,
                    nativeThreadRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: yield* queryRunner.allocateSessionId,
                      strength: "strong" as const,
                    },
                    nativeConversationHeadRef: null,
                    nativeMetadata: null,
                    goal: null,
                    pendingBackgroundTasks: [],
                    status: "idle" as const,
                    lastRunOrdinal: null,
                    updatedAt: now,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const recordedCursor =
                inherited ??
                (yield* resolveClaudeRollbackResumeSessionAt(rollbackInput, (turns) =>
                  cursorBeforeTurns(nativeThreadId, turns, "message"),
                ));
              const resumeSessionAt =
                recordedCursor === null || recordedCursor === inherited
                  ? recordedCursor
                  : ((yield* resolveCopiedCursor(nativeThreadId, recordedCursor)) ??
                    recordedCursor);
              return {
                providerThread: {
                  ...canonical,
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          askSideQuestion: Effect.fn("ClaudeAdapterV2.askSideQuestion")(
            function* (sideInput) {
              yield* keepWarm?.stop ?? Effect.void;
              const nativeThreadId = yield* getRoutingNativeThreadId(sideInput.providerThread);
              const liveQuery = yield* Ref.get(queryContext);
              if (
                liveQuery === null ||
                liveQuery.stopping ||
                liveQuery.nativeThreadId !== nativeThreadId ||
                // A mode change can leave the previous process alive until its turn ends.
                // Ask the matching fork instead of changing that process under the turn.
                // The mode it was started in: Claude's own plan mode is no change of the chat's.
                (sideInput.runtimePolicy !== undefined &&
                  liveQuery.openedPermissionMode !==
                    permissionModeForClaudeRuntimePolicy(sideInput.runtimePolicy)) ||
                liveQuery.query.askSideQuestion === undefined
              ) {
                return Option.none();
              }
              const { onRetry } = sideInput;
              sideQuestionRetry = onRetry;
              const answer = yield* liveQuery.query
                .askSideQuestion(sideInput.question, sideInput.history)
                .pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (sideQuestionRetry === onRetry) sideQuestionRetry = undefined;
                    }),
                  ),
                );
              return Option.some({
                response: answer?.response ?? "",
                ...(answer?.synthetic === true ? { synthetic: true } : {}),
              });
            },
            (effect) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: "Claude could not answer the side question",
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapterV2.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getRoutingNativeThreadId(
                forkInput.sourceProviderThread,
              );
              yield* closeLiveQueryForNativeThread(sourceNativeThreadId, { keepsPrograms: true });
              const recordedCursor = yield* resolveClaudeForkUpToMessageId(forkInput, (turns) =>
                cursorBeforeTurns(sourceNativeThreadId, turns, "message"),
              );
              const upToMessageId =
                recordedCursor === undefined
                  ? undefined
                  : ((yield* resolveCopiedCursor(sourceNativeThreadId, recordedCursor)) ??
                    recordedCursor);
              const forkOptions: ForkSessionOptions = {
                ...(input.runtimePolicy.cwd === null ? {} : { dir: input.runtimePolicy.cwd }),
                ...(upToMessageId === undefined ? {} : { upToMessageId }),
              };
              const forked = yield* queryRunner.forkSession({
                configDir: historyConfigDir(input.runtimePolicy.cwd),
                sessionId: currentNativeSessionId(sourceNativeThreadId),
                options: forkOptions,
                threadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
              });
              openedNativeThreads.add(forked.sessionId);
              const now = yield* DateTime.now;
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(claudeAttachmentBudget === undefined
                  ? {}
                  : { nativeMetadata: { claudeAttachmentBudget } }),
                now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        if (input.keepWarm !== undefined) {
          keepWarm = yield* input.keepWarm.open({
            id: input.providerSessionId,
            threadId: input.threadId,
            idle: Effect.gen(function* () {
              const live = yield* Ref.get(queryContext);
              if (live === null || live.stopping || live.query.warmCache === undefined)
                return "no_live_query";
              if ((yield* Ref.get(activeTurn)) !== null) return "active_turn";
              if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return "pending_request";
              if (yield* runtime.hasPendingBackgroundWork!) return "background_work";
              return warmBlockedReason;
            }),
            ping: (pingInput) =>
              Effect.gen(function* () {
                const live = yield* Ref.get(queryContext);
                if (
                  live === null ||
                  live.stopping ||
                  live.query.warmCache === undefined ||
                  (yield* Ref.get(activeTurn)) !== null
                )
                  return yield* queryRunnerError("not_idle", "keepWarm");
                return yield* live.query.warmCache(pingInput);
              }),
          });
          const warmHandle = keepWarm;
          warmSessions.add(warmHandle);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              warmSessions.delete(warmHandle);
            }),
          );
        }
        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type ClaudeAdapterV2DriverEnv =
  | ClaudeAgentSdkQueryRunner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ServerConfig.ServerConfig;

const CLAUDE_BASH_ENV_FILE_NAME = "claude-bash-env.sh";

/**
 * Claude Code gives a Bash command with a `<` in it an input that is never closed, so a later
 * reader (`cat`, `grep` without a file, an `npx` question) waits for the timeout. It sources
 * CLAUDE_ENV_FILE before every command, and ours closes that input. A file the user set is kept.
 */
const withClaudeBashInputClosed = Effect.fn("withClaudeBashInputClosed")(function* (
  environment: NodeJS.ProcessEnv,
  stateDir: string,
) {
  // PowerShell drops the whole session environment when the file holds more than assignments.
  if ((yield* HostProcess.Platform) === "win32") return environment;
  const path = yield* Path.Path;
  const preset = environment.CLAUDE_ENV_FILE;
  // A server started by a Claude chat inherits the outer server's file, which may go away.
  if (preset && path.basename(preset) !== CLAUDE_BASH_ENV_FILE_NAME) return environment;
  const envFile = path.join(stateDir, CLAUDE_BASH_ENV_FILE_NAME);
  return yield* writeFileStringAtomically({
    filePath: envFile,
    contents: "exec 0</dev/null\n",
  }).pipe(
    Effect.as<NodeJS.ProcessEnv>({ ...environment, CLAUDE_ENV_FILE: envFile }),
    Effect.catch((cause) =>
      Effect.logWarning("Could not write the Claude Bash environment file.", {
        envFile,
        cause,
      }).pipe(Effect.as(environment)),
    ),
  );
});

export const createClaudeAdapterV2 = Effect.fn("ClaudeAdapterV2Driver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterV2Options,
      "scopedLimitNames" | "onUsageLimits" | "launchEnvironment" | "takesOverChats"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const mergedEnvironment = yield* mergeProviderInstanceEnvironment(environment, hostEnvironment);
    // With a launch hook the fallback token joins only the processes it picks.
    const baseEnvironment =
      hooks.launchEnvironment === undefined
        ? mergedEnvironment
        : splitClaudeToken(mergedEnvironment).environment;
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const crypto = yield* Crypto.Crypto;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      claudeEnvironment,
    );
    return yield* makeClaudeAdapterV2({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: yield* withClaudeBashInputClosed(claudeEnvironment, serverConfig.stateDir),
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      crypto,
      idAllocator,
      queryRunner,
      continuationRequests,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);

export const ClaudeAdapterV2Driver: ProviderAdapterDriver<
  ClaudeSettings,
  ClaudeAdapterV2DriverEnv
> = {
  driverKind: CLAUDE_PROVIDER,
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => DEFAULT_CLAUDE_SETTINGS,
  create: (input) => createClaudeAdapterV2(input, {}),
};
