/**
 * PiAdapterV2 — orchestrator-v2 adapter for the Pi coding agent
 * (https://pi.dev), driving `pi --mode rpc` over stdio JSONL via `PiRpc.ts`.
 *
 * Design intent: honor the user's Pi customizations. The process is spawned
 * with no `--no-*` flags, so the user's extensions, skills, prompt templates,
 * AGENTS.md / SYSTEM.md context, settings.json, custom models, and auth all
 * load exactly as they do in the `pi` TUI. Sessions are stored by Pi itself
 * (default `~/.pi/agent/sessions/`), and the session file path is the durable
 * `nativeThreadRef`, so a thread started in T3 can be resumed from the TUI
 * and vice versa.
 *
 * Turn lifecycle: `agent_settled` is the only terminal signal. `agent_end`
 * merely closes one low-level run — compaction retries, auto-retries, and
 * queued continuations may still follow it, so the turn stays open until Pi
 * reports the session settled. An extension can start detached compaction as
 * that signal unwinds, so the adapter confirms Pi is idle before terminalizing.
 *
 * Extension UI: Pi extensions raise dialogs through `extension_ui_request`.
 * Dialog methods become v2 runtime requests (`confirm` → approval_request,
 * `select`/`input`/`editor` → user_input_request); answers travel back as
 * `extension_ui_response`. `notify` becomes a completed activity item.
 * Terminal-only decoration such as status, widget, title, and editor-text
 * updates has no matching T3 surface and is ignored.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { agentExitWasSigkill, AgentScope } from "@t3tools/shared/AgentScope";
import { supportedPiThinkingLevelsFromModel } from "./thinkingCapabilities.ts";
import {
  thinkingLevelCandidates,
  thinkingFallbackNotice,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import { readToolOutputImage } from "@t3tools/shared/toolOutput";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import * as Predicate from "effect/Predicate";
import {
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderGoalStatus,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type PlanId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type MessageId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { PiSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { parsePiCompactCommand, type PiCompactCommand } from "./commands.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { mcpFailureNotice } from "@t3tools/provider-core/server/mcpFailureNotice";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  currentAgentBehavior,
  isSlashCommand,
  orchestrationInstructionsFor,
  SubagentsEnabled,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  describePiEnd,
  makePiRpcConnection,
  piExtensionDisplayName,
  findReportedPiModel,
  isAmbiguousPiModel,
  parsePiModelSlug,
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcConnection,
  type PiRpcError,
  type PiRpcRecord,
} from "./rpc.ts";
import { makePiGeneration, meterPiEvent, type PiGeneration } from "./generation.ts";
import { generationSnapshot } from "@t3tools/shared/generationRate";
import {
  buildPiRpcLaunch,
  isStepFileChangeTool,
  materializePiT3McpExtension,
  writePiMcpFile,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";
import { PI_FLAVOR, STEP_CODE_FLAVOR, type PiFlavor } from "./flavor.ts";
import {
  PI_FILE_CHANGE_TOOLS,
  PI_T3_COMPACTION_EXTENSION_SOURCE,
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_COMPACTION_POINT_STATUS,
  PI_T3_PREPARED_COMPACTION_COMMAND,
  PI_T3_SKILL_RANGE_COMMAND,
  piApprovalPrompt,
} from "./mcpExtensionSource.ts";

/** Pi offers only models whose provider is signed in, so this also covers a sign-in that ended. */
class PiModelSelectionError extends Schema.TaggedError<PiModelSelectionError>()(
  "PiModelSelectionError",
  { label: Schema.String, model: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.label} does not offer the model "${this.model}". Check that its provider is signed in, or choose another model, then retry.`;
  }
}

export const PI_PROVIDER = PI_FLAVOR.kind;

/**
 * Sentinel model slug meaning "do not call set_model": Pi resolves the model
 * from the user's own settings.json (`defaultProvider`/`defaultModel`).
 */
const PI_INHERIT_MODEL_SLUG = "default";

const STREAM_FLUSH_MS = 50;
const PI_REQUEST_TIMEOUT_MS = 15_000;
// Session lifecycle hooks reload extensions, MCP servers and language servers.
const encodePiJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const PI_SESSION_TIMEOUT_MS = 60_000;
// A compaction of a large session takes minutes; one still running after this is stuck.
const PI_BACKGROUND_COMPACTION_TIMEOUT_MS = 20 * 60_000;
const PI_UNSOLICITED_ACTIVITY_ERROR =
  "Pi started agent work outside an active SSHCode turn. The session was stopped to prevent invisible tool execution.";
const SETTLE_PROBE_MAX_ATTEMPTS = 3;
const OPENING_WAKE_GRACE = Duration.seconds(5);
const SETTLE_PROBE_RETRY_DELAY = Duration.millis(100);

const PiProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    // Mode changes restart this process so the injected permission hook gets
    // one immutable policy for its whole lifetime.
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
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
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    // Pi exposes a blocking tool_call extension hook. The T3 bridge uses it
    // for supervised and auto-accept modes and forwards its confirmations
    // through the same extension UI protocol as user-installed extensions.
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    // T3 delegation uses the shared MCP `delegate_task` path. Installed Pi
    // subagent extensions are observed best-effort, but their official tool
    // runs children with --no-session and exposes no resumable child id.
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    // T3 delivers both full and delta handoffs through Pi's normal user-message
    // input, so neither strategy depends on a Pi-specific context hook.
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    // CommandPolicy.ensureRollback requires the snapshot whenever provider
    // rollback is enabled; rollbackThread returns the updated provider thread.
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface PiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: PiSettings;
  readonly flavor?: PiFlavor;
  readonly environment: NodeJS.ProcessEnv;
  /**
   * Where to offer a wake turn for provider-initiated work. Without one, such
   * work has no owner and the adapter stops it.
   */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

/** Concatenate the `text` fields of a Pi content-block array. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : "";
  }
  return content
    .map((block) => {
      if (recordField(block, "type") === "text") return recordString(block, "text") ?? "";
      return "";
    })
    .join("");
}

const MAX_STRUCTURED_TOOL_OUTPUT_BYTES = 64 * 1024;

/** Preserve complete structured JSON only when its size and traversal remain bounded. */
function isBoundedStructuredToolValue(value: unknown): boolean {
  let bytes = MAX_STRUCTURED_TOOL_OUTPUT_BYTES;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 32 || --nodes < 0 || bytes < 0) return false;
    if (Array.isArray(entry)) {
      bytes -= 2 + entry.length;
      return entry.every((item) => visit(item, depth + 1));
    }
    if (Predicate.isObject(entry)) {
      bytes -= 2;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (key.length > bytes) return false;
        bytes -= Buffer.byteLength(JSON.stringify(key), "utf8") + 2;
        if (!visit(entry[key], depth + 1)) return false;
      }
      return bytes >= 0;
    }
    if (typeof entry === "string" && entry.length > bytes) return false;
    bytes -= Buffer.byteLength(JSON.stringify(entry) ?? "null", "utf8");
    return bytes >= 0;
  };
  return visit(value, 0);
}

/** Keep model content and distinct typed values; server ingestion owns image byte policy. */
function piToolOutput(result: unknown, toolName: string): unknown {
  const rawContent = recordField(result, "content");
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  let structured = recordField(result, "structuredContent");
  // Pi MCP tools return the full CallToolResult to scripts. The model content
  // is already captured, so store only its distinct structured payload.
  const details = recordField(result, "details");
  const isMcpResult =
    toolName.startsWith("mcp__") &&
    recordString(details, "server") !== undefined &&
    recordString(details, "tool") !== undefined &&
    Array.isArray(recordField(structured, "content"));
  if (isMcpResult) {
    structured = recordField(structured, "structuredContent");
  }
  if (typeof structured === "string" && structured === contentText(content)) {
    structured = undefined;
  }
  // Native read repeats its image and first text note as structured output.
  // Drop only that exact mirror; an extension's extra metadata stays distinct.
  if (toolName === "read" && Predicate.isObject(structured)) {
    const image = readToolOutputImage(structured);
    const note =
      recordString(
        content.find((block) => recordField(block, "type") === "text"),
        "text",
      ) ?? "";
    if (
      image !== null &&
      Object.keys(structured).every((key) => ["type", "data", "mimeType", "note"].includes(key)) &&
      recordString(structured, "note") === note &&
      content.some((block) => {
        const match = readToolOutputImage(block);
        return match !== null && match.mimeType === image.mimeType && match.data === image.data;
      })
    ) {
      structured = undefined;
    }
  }
  if (structured !== undefined && !isBoundedStructuredToolValue(structured)) {
    return {
      content: [
        ...content,
        {
          type: "text",
          text: "Structured output omitted because it exceeds the stored result limit.",
        },
      ],
    };
  }
  if (
    !isMcpResult &&
    structured === undefined &&
    content.every((block) => recordField(block, "type") === "text")
  ) {
    const text = contentText(content);
    return text.length > 0 ? text : undefined;
  }
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
  };
}

const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// ── per-session state ─────────────────────────────────────────

interface PiStreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  flushScheduled: boolean;
  /** Undefined until first shown. A restart clears the text but still owes a final update. */
  publishedText: string | undefined;
  sentParagraph: boolean;
  readonly startedAt: DateTime.Utc;
}

type PiCompactionStatus = "running" | "completed" | "failed" | "cancelled";

interface PiCompactionState {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
}

interface PiProviderRetryState {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

function compactionTitle(status: PiCompactionStatus): string {
  switch (status) {
    case "running":
      return "Compacting context...";
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "cancelled":
      return "Context compaction stopped";
  }
}

// When each Pi event reached the adapter; events held for a wake are handled later.
const piEventArrivals = new WeakMap<PiRpcRecord, DateTime.Utc>();

/** The turn's output speed, once a message has been timed. */
function piGenerationField(turn: Pick<ActivePiTurn, "generation">) {
  const generation = generationSnapshot(turn.generation.meter);
  return generation === undefined ? {} : { generation };
}

const nonNegativeInteger = (input: unknown, key: string): number | undefined => {
  const value = recordNumber(input, key);
  return value === undefined ? undefined : Math.max(0, Math.trunc(value));
};

interface OpenPiSubagent {
  readonly agent: string;
  /** Step Code's name for the task. */
  readonly description?: string | undefined;
  readonly task: string;
  readonly model: string | null;
}

interface AsyncPiStep {
  readonly status: OrchestrationV2Subagent["status"];
  readonly agent: string;
  readonly model: string | null;
}

interface AsyncPiRun {
  readonly turn: ActivePiTurn;
  readonly toolCallId: string;
  readonly toolItemId: string;
  readonly members: Map<string, string>;
  awaitingWake?: boolean;
  reported?: boolean;
  readonly emitted: Map<string, AsyncPiStep>;
  /** Tasks of a Step Code lane, which reports its answers and its end by itself. */
  readonly lane?: Map<number, { readonly task: OpenPiSubagent; answer?: string }>;
}

const makeItemPosition = (
  input: ProviderAdapter.ProviderAdapterV2TurnInput,
  turn: OrchestrationV2ProviderTurn,
) => ({
  ids: {
    threadId: input.threadId,
    runId: input.runId,
    providerThreadId: input.providerThread.id,
    providerTurnId: turn.id,
  },
  nextOrdinal: input.providerTurnOrdinal * 100 + 1,
});

const STEP_TASK_TOOLS = new Set(["task_create", "task_update", "task_list"]);

interface PiToolItem {
  readonly id: string;
  parent?: string;
  openItem?: Extract<
    OrchestrationV2TurnItem,
    { type: "command_execution" | "file_change" | "dynamic_tool" }
  >;
}

interface ActivePiTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  /** Output speed of this turn's assistant messages (see generation.ts). */
  readonly generation: PiGeneration;
  readonly itemOrdinals: Map<string, number>;
  readonly itemPosition: ReturnType<typeof makeItemPosition>;
  /** Increments on assistant `message_start` so content indexes stay unique. */
  messageOrdinal: number;
  /** Only the current assistant message can be corrected or retried. */
  readonly streamItems: Map<string, PiStreamItemState>;
  readonly openSubagents: Map<string, Map<string, OpenPiSubagent>>;
  readonly toolArgs: Map<string, unknown>;
  readonly toolItems: Map<string, PiToolItem>;
  nextToolOrdinal: number;
  /** The plan that carries Step Code's to-do list in this turn. */
  taskPlanId?: PlanId;
  /**
   * First-seen time per `toolCallId`. Later update/end events reuse it so a
   * tool keeps one start timestamp and reports a real duration.
   */
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  interrupted: boolean;
  /** Cancellation of the latest native run; new work can recover before settlement. */
  nativeAborted: boolean;
  /** A length stop can still recover through automatic compaction. */
  replyCutShort: boolean;
  /**
   * Whether any agent run activity was observed. Command-only prompts (pure
   * extension slash commands) never start an agent run and never emit
   * `agent_settled`; their deferred prompt ack plus an idle probe settles
   * the turn instead.
   */
  sawAgentActivity: boolean;
  /** A user prompt joined provider-native work whose settlement may already be queued. */
  adoptedWake: boolean;
  /** Older versions of Pi do not say whether a slash command started a run. */
  readonly promptMayBeCommandOnly: boolean;
  /** The prompt was acknowledged and can finish without an agent_settled event. */
  commandAcknowledged: boolean;
  /** Pi reports context as unknown immediately after compaction; keep its estimate for the meter. */
  latestCompactionAfterTokens: number | null;
  /** Last streamed usage total already emitted on the running turn. */
  lastLiveUsedTokens: number | null;
  readonly usage: {
    samples: number;
    incomplete: boolean;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    reasoningTokens?: number;
    hasSubagents: boolean;
  };
  /** Invalidates idle snapshots when new work starts after a settle probe. */
  settleProbeGeneration: number;
  /** An extension may start compaction immediately after Pi emits agent_settled. */
  settleWhenIdle: boolean;
  compactionCancelled: boolean;
  /** RPC compact is in flight; Pi abort does not cancel it. */
  manualCompactInFlight: boolean;
  activeCompaction: PiCompactionState | null;
  activeProviderRetry: PiProviderRetryState | null;
  failure: ReturnType<typeof makeProviderFailure> | null;
  /** The prompt this turn sent, until Pi reads it: messages sent meanwhile wait behind it. */
  unreadPrompt: string | undefined;
  /** Pi reads queued steering at the next step boundary in prompt order. */
  readonly unreadSteers: Map<MessageId, { readonly text: string; readonly queued: boolean }>;
  /** Native retry can recover its work without accepting a rejected joining prompt. */
  rejectedPromptFailure: ReturnType<typeof makeProviderFailure> | null;
  /** Session-tree refs read just before Stop terminates Pi, when no read is possible later. */
  stopTreeRefs?: PiTurnTreeRefs | null;
}

interface PiTurnTreeRefs {
  /** Omitted keeps the synthetic ref; null means the turn left nothing on the active branch. */
  readonly nativeTurnRef: OrchestrationV2ProviderRef | null | undefined;
  readonly leafId: string | null;
  /** Set after a native rewind: every user entry still on the active branch. */
  readonly retainedNativeTurnIds: ReadonlyArray<string> | undefined;
}

interface PendingPiPrompt {
  readonly nativeRequestId: string;
  readonly method: "select" | "confirm" | "input" | "editor";
  readonly questionId: string;
  readonly approvalKey: string;
  readonly expiresAt: number | null;
  expirationFiber: Fiber.Fiber<void> | null;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
  readonly customAnswerRoute: PiCustomAnswerRoute | undefined;
}

/**
 * The ask_user_question extension misreads typed text sent as a select value, so a custom answer
 * picks the select's last "Type something." line and answers the input dialog that follows.
 */
interface PiCustomAnswerRoute {
  readonly optionLines: ReadonlyArray<unknown>;
  readonly sentinel: string;
  readonly followUpTitlePrefix: string;
}

/**
 * The T3 bridge confirms tool calls as `Allow <tool>?`. Edits surface as
 * file-change approvals so clients render them like other providers' edits;
 * every other confirmation, including ones from user extensions, is a command.
 */
function piApprovalRequestKind(title: string, stepCode: boolean): "command" | "file-change" {
  if (stepCode) {
    const nativeName = /^(?:Approve|Dangerous) (\S+) \[/.exec(title)?.[1];
    if (nativeName !== undefined && isStepFileChangeTool(nativeName)) return "file-change";
  }
  const toolName = /^Allow (\S+)\?$/.exec(title)?.[1];
  return toolName !== undefined &&
    (PI_FILE_CHANGE_TOOLS as ReadonlyArray<string>).includes(toolName)
    ? "file-change"
    : "command";
}

/**
 * Pi's one report of MCP servers that failed or want a sign-in, as the notices other agents' chats
 * show. Undefined for any other message, and for a report with a line this build does not know.
 */
export function piMcpNotices(
  message: string,
  givenServers: ReadonlySet<string>,
): ReadonlyArray<string> | undefined {
  const [head, ...lines] = message.split("\n");
  if (head !== "MCP servers need attention:") return undefined;
  const notices: Array<string> = [];
  for (const line of lines) {
    if (line === "Run /mcp to fix.") continue;
    const [, name, state] = /^ {2}(.+?): (needs sign-in|failed: .*)$/.exec(line) ?? [];
    if (name === undefined || state === undefined) return undefined;
    notices.push(
      mcpFailureNotice({
        name,
        error: state,
        needsSignIn: state === "needs sign-in",
        signInCommand: givenServers.has(name) ? undefined : `pi mcp login ${name}`,
      }),
    );
  }
  return notices;
}

/**
 * Step Code asks with the call's internal id, its input clipped to one line of 240 characters and
 * a note about batches. Shows the whole command or the file instead, and why a dangerous one asks.
 */
function stepApprovalPrompt(
  title: string,
  message: string | undefined,
  toolArgs: ReadonlyMap<string, unknown> | undefined,
): string | undefined {
  const [, callId, reason, clipped] =
    /^Call: (\S+)\n(.*?)\n\n(.*)\n\nBatch calls may ask separately\n/su.exec(message ?? "") ?? [];
  if (callId === undefined) return undefined;
  const args = toolArgs?.get(callId);
  const target = recordString(args, "command") ?? recordString(args, "path") ?? clipped;
  return title.startsWith("Dangerous ") ? `${reason}\n\n${target}` : target;
}

interface PiThreadState {
  providerThread: OrchestrationV2ProviderThread;
  activeTurn: ActivePiTurn | null;
  /** Retain only the item position for extension output that arrives after settlement. */
  lastOutput: ActivePiTurn["itemPosition"] | null;
  /** Files an extension moved this thread off (ctx.newSession); queued turns may still name them. */
  readonly supersededSessionFiles: Set<string>;
  /** Step Code's goal once it reported one; a turn starts from an older copy of the thread. */
  goal?: OrchestrationV2ProviderGoal | null;
}

const isLiveSessionOf = (state: PiThreadState, nativeId: string | null | undefined) =>
  nativeId === state.providerThread.nativeThreadRef?.nativeId ||
  (nativeId != null && state.supersededSessionFiles.has(nativeId));

interface PiWake {
  readonly startedAt: DateTime.Utc;
  readonly state: PiThreadState;
  readonly events: Array<PiRpcRecord>;
}

// ── adapter ───────────────────────────────────────────────────

export const makePiAdapterV2 = Effect.fn("makePiAdapterV2")(function* (
  options: PiAdapterV2Options,
) {
  const subagentsEnabledFor = yield* SubagentsEnabled;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const prepareChatEnvironment = yield* ProviderHost.chatEnvironment;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { continuationRequests, flavor = PI_FLAVOR } = options;
  const driver = flavor.kind;
  const stepCode = flavor === STEP_CODE_FLAVOR;
  const capabilities = stepCode
    ? {
        ...PiProviderCapabilitiesV2,
        planning: {
          ...PiProviderCapabilitiesV2.planning,
          emitsProposedPlan: true,
          emitsTodoList: true,
        },
      }
    : PiProviderCapabilitiesV2;

  function providerRef(
    nativeId: string,
    strength: "strong" | "weak" = "strong",
  ): OrchestrationV2ProviderRef {
    return { driver, nativeId, strength };
  }

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    ...(!stepCode ? { ignoresInteractionMode: true as const } : {}),
    openSession: Effect.fn("PiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const mcpSession = yield* mcpSessions.read(input.threadId);
      const givenMcpServers = new Set(mcpSession?.tools?.servers.map(({ name }) => name));
      // Step Code speaks Pi RPC, but it does not load the Pi extension commands.
      const backgroundCompactionEnabled = stepCode
        ? Effect.succeed(false)
        : (input.backgroundCompaction ?? Effect.succeed(false));
      const provideCacheFs = <A, E, R>(effect: Effect.Effect<A, E, R | FileSystem.FileSystem>) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      // The extension owns both the optional MCP bridge and Pi's permission
      // hook. Materialize it even when this session has no MCP credential so
      // Supervised never silently degrades to unrestricted tool execution.
      const extensionPath = yield* provideCacheFs(
        materializePiT3McpExtension(host.paths.providerStatusCacheDir),
      );
      const resolvedLaunchArgs = resolvePiLaunchArgs(options.settings.launchArgs, flavor);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }
      const sessionHeaderNamesCwd = Effect.fnUntraced(function* (sessionFile: string) {
        const header = yield* fileSystem.stream(sessionFile).pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (header === undefined) return true;
        const sessionCwd = recordString(Option.getOrUndefined(decodeSessionLine(header)), "cwd");
        if (sessionCwd === undefined || sessionCwd === cwd) return true;
        const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        return sessionCwd === realCwd;
      });
      const sessionFileIsGone = (sessionFile: string) =>
        fileSystem.exists(path.resolve(cwd, sessionFile)).pipe(
          Effect.map((exists) => !exists),
          Effect.orElseSucceed(() => false),
        );
      // Asked before the spawn: Pi puts an empty session where the file was.
      const initialSessionGone =
        input.initialNativeThreadId !== undefined &&
        (yield* sessionFileIsGone(input.initialNativeThreadId));
      // Spawning on a session from another cwd would skip the handoff fork in registerThread.
      const initialSessionPath =
        !stepCode &&
        input.initialNativeThreadId !== undefined &&
        path.isAbsolute(input.initialNativeThreadId) &&
        (yield* sessionHeaderNamesCwd(input.initialNativeThreadId))
          ? input.initialNativeThreadId
          : undefined;
      const startConnection = Effect.fnUntraced(function* (sessionPath?: string) {
        // A fallback needs its own process scope and one-use MCP file.
        const connectionScope = yield* Scope.fork(scope, "sequential");
        return yield* Effect.gen(function* () {
          const environment = yield* prepareChatEnvironment({
            instanceId: options.instanceId,
            driver,
            threadId: input.threadId,
            model: input.modelSelection.model,
            // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
            environment: { ...options.environment, T3CODE_THREAD_ID: input.threadId },
          });
          const launch = buildPiRpcLaunch({
            sessionPath,
            userMcpFile: yield* provideCacheFs(
              McpProviderSession.withCommandsOnFirstUse(mcpSession, { cwd, environment }).pipe(
                Effect.flatMap(writePiMcpFile),
              ),
            ),
            flavor,
            launchArgs: resolvedLaunchArgs.args,
            environment,
            mcpSession,
            extensionPath,
            runtimeMode: input.runtimePolicy.runtimeMode,
            subagentsOff: !subagentsEnabledFor(input.threadId),
            // Settings > Agents levels at launch, as other harnesses read them per session;
            // a bot home chat also gets its bot block.
            instructions: `${orchestrationInstructionsFor(
              input.threadId,
              subagentsEnabledFor,
              input.isSubagent === true,
            ).trim()}\n\n${buildRuntimeInstructions({ harness: flavor.label })}`,
            lowTokens: currentAgentBehavior().tokens === "low",
            ...(input.isSubagent ? { isSubagent: true } : {}),
          });
          const scopedLaunch = yield* agentScope.wrap({
            command: options.settings.binaryPath || flavor.command,
            args: launch.args,
            name: flavor.command,
            threadId: input.threadId,
            env: launch.env,
          });
          // Finalizers run in reverse order: reap detached work after terminating Pi.
          const scopeUnit = scopedLaunch.unit;
          let agentWasKilled = false;
          let stoppingAgent = false;
          const stopScope =
            scopeUnit === undefined
              ? Effect.void
              : yield* Effect.cached(
                  Effect.suspend(() => agentScope.stop(scopeUnit, agentWasKilled)),
                );
          yield* Effect.addFinalizer(() => stopScope);
          const connection: PiRpcConnection = yield* makePiRpcConnection({
            command: scopedLaunch.command,
            args: scopedLaunch.args,
            cwd,
            env: launch.env,
            onTerminate: () => {
              stoppingAgent = true;
            },
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
            ),
          );
          // Detached children can keep stdout open after Pi exits.
          if (scopeUnit !== undefined) {
            yield* connection.exited.pipe(
              Effect.matchEffect({
                onFailure: (error) => {
                  agentWasKilled = !stoppingAgent && agentExitWasSigkill(error.cause);
                  return stopScope;
                },
                onSuccess: () => stopScope,
              }),
              Effect.forkIn(connectionScope),
            );
          }
          return { connection, scope: connectionScope, scopeUnit };
        }).pipe(
          Effect.provideService(Scope.Scope, connectionScope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(connectionScope, exit) : Effect.void,
          ),
        );
      });
      let started = yield* startConnection(initialSessionPath);
      let connection: PiRpcConnection = started.connection;
      const initialActivationDone = yield* Deferred.make<void>();
      let initialActivationPending = initialSessionPath !== undefined;
      let initialRequestStarted = false;
      let stepPlanMode: boolean | undefined;
      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const pendingPrompts = new Map<string, PendingPiPrompt>();
      // Custom answers waiting for their ask_user_question follow-up input, keyed by title prefix.
      // FIFO per prefix: the extension asks each follow-up right after its own select is answered.
      const customAnswerFollowUps = new Map<string, string[]>();
      const sessionApprovals = new Set<string>();
      // Answering a dialog and terminalizing a turn both publish lifecycle
      // events. Pi can settle immediately after `extension_ui_response`, so
      // serialize the two paths to stop `turn.terminal` from overtaking the
      // dialog's own resolution updates.
      const sessionEventPermit = yield* Semaphore.make(1);
      let threadState: PiThreadState | null = null;
      // Nested tools can outlive their caller and keep sending events while a later turn runs.
      const asyncRuns = new Map<string, AsyncPiRun>();
      // A status snapshot can precede the tool result identifying its owner.
      let latestAsyncRuns: ReadonlyArray<unknown> = [];
      const openTools = new Map<string, ActivePiTurn>();
      // Top-level tools closed on transport error so late updates never land on the retry turn.
      const closedTools = new Set<string>();
      /** Step Code's to-do list, by task id. It lives as long as Step's session does. */
      const stepTasks = new Map<string, { readonly text: string; readonly status: string }>();
      const hasOutlivedOpenTools = (providerThreadId?: OrchestrationV2ProviderThread["id"]) => {
        for (const owner of openTools.values()) {
          if (owner === threadState?.activeTurn) continue;
          if (
            providerThreadId === undefined ||
            owner.turnInput.providerThread.id === providerThreadId
          )
            return true;
        }
        return false;
      };
      let registrationAttempted = initialSessionPath !== undefined;
      let registrationLifecycle: Deferred.Deferred<void> | null = null;
      let registrationInProgress = false;
      let lastNativeThreadId: string | null = initialSessionPath ?? null;
      // User Stop intentionally tears down this RPC process after aborting.
      // Keep that intent beyond turn finalization so the later stdout close is
      // not mistaken for an unexpected transport failure.
      let stopRequested = false;
      // Native work is held until an orchestrator-owned continuation or user
      // turn attaches. The guard remains for sessions with no routable owner.
      let unsolicitedActivityDetected = false;
      let pendingWake: PiWake | null = null;
      /** A run Pi began while its session was still opening, as Step Code does for an open goal. */
      let openingWake: Array<PiRpcRecord> | null = null;
      let failedOpeningEnd: PiRpcRecord | undefined;
      let rollbackBarrier: Deferred.Deferred<
        void,
        ProviderAdapter.ProviderAdapterProtocolError
      > | null = null;
      let closed = false;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          asyncRuns.clear();
          openTools.clear();
          closedTools.clear();
          closed = true;
          pendingWake = null;
          if (rollbackBarrier !== null)
            yield* Deferred.fail(
              rollbackBarrier,
              protocolError(`${flavor.label} session closed during rollback`),
            );
        }),
      );
      let appliedModel: string | null = null;
      let thinkingModel: unknown;
      const reportedEfforts = new Set<string>();
      let appliedThinking: string | null = null;
      /** Last thread title synced into pi's session name (`/resume` listing). */
      let appliedSessionName: string | null = null;
      /** Extension failures raised during startup are attached to the next turn. */
      const outOfTurnExtensionErrors: Array<PiRpcRecord> = [];
      /**
       * Leaf entry id of the pi session tree as of the last turn boundary.
       * Turn-start user entries are located relative to it, giving each
       * provider turn a durable native ref for session-tree rollback.
       */
      let lastKnownLeaf: string | null = null;
      /**
       * Set when a `get_entries` capture failed. Pi may have advanced past
       * `lastKnownLeaf` since, so the cursor no longer bounds a single turn
       * and the next capture re-syncs it instead of trusting it.
       */
      let leafCursorStale = false;
      // Pi's own configured defaults, captured from the first `get_state` so
      // that selecting the displayed "Pi default" again can restore them. Pi
      // has no "unset" commands, so the baselines have to be replayed
      // explicitly.
      let baselineModel: { provider: string; modelId: string } | null = null;
      let nativeCompacting = false;
      // Whether T3's extension may hold a prepared summary. Extension commands run even
      // mid-compaction, so clears wait for compaction_end, which clears any summary: the
      // scheduler forgets its copy on every compaction, and a failed one leaves it installed.
      let preparedMayBeInstalled = false;
      let nativeCompactions = 0;
      const preparedHandOffPermit = Semaphore.makeUnsafe(1);
      // Whether this adapter turned on the extension's compaction point reports.
      let compactionPointReporting = false;
      let baselineThinking: string | null = null;
      /** Context window of the model Pi currently runs, from get_state and set_model. */
      let contextWindow: number | null = null;
      // Where Pi compacts for its current model; null while unreported or auto-compaction is off.
      // Only background compaction reads it, so usage and the context meter stay as before.
      let compactionPoint: { readonly model: string; readonly tokens: number } | null = null;
      // Models a copy without extensions cannot load, such as ones an extension registers.
      const copyUnsupportedModels = new Set<string>();
      const listedModels = new Map<string, unknown>();
      const modelContextWindows = new Map<string, number>();
      let modelsDiscovered = false;
      // Prompt responses carry no id. Keep their session-wide send order and
      // owner so a late ack from a settled turn cannot affect the next turn.
      const pendingPromptResponses: Array<{
        readonly messageId?: MessageId;
        readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
        readonly kind: "turn_start" | "steer";
      }> = [];
      const pendingCompactResponses: Array<{
        readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
        readonly kind: "turn_start" | "steer";
      }> = [];

      const compactRpcRecord = (command: PiCompactCommand): PiRpcRecord =>
        command.customInstructions === undefined
          ? { type: "compact" }
          : { type: "compact", customInstructions: command.customInstructions };

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const emitSteerStatus = (
        turn: ActivePiTurn,
        messageId: MessageId,
        status: "pending" | "completed" | "cancelled",
        atPromptStart = false,
      ) =>
        emit({
          type: "steer.updated",
          driver,
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          messageId,
          status,
          ...(atPromptStart ? { atPromptStart: true } : {}),
        });
      const markSteerQueued = (turn: ActivePiTurn, messageId: MessageId) => {
        const steer = turn.unreadSteers.get(messageId);
        if (steer === undefined || steer.queued) return Effect.void;
        turn.unreadSteers.set(messageId, { ...steer, queued: true });
        return emitSteerStatus(turn, messageId, "pending");
      };
      const queuedSteer = (turn: ActivePiTurn, messageId: MessageId, data: unknown) => {
        const disposition = recordString(data, "disposition");
        if (disposition === "queued") return markSteerQueued(turn, messageId);
        // Step Code and older Pi versions leave it out; their `queue_update` tells what waits.
        if (disposition !== undefined) turn.unreadSteers.delete(messageId);
        return Effect.void;
      };

      const updateProviderSession = (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = sessionEntity.lastError,
      ) =>
        Effect.gen(function* () {
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, status, lastError, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver,
            providerSession: sessionEntity,
          });
        });

      const updateProviderThread = (
        state: PiThreadState,
        patch: Partial<OrchestrationV2ProviderThread>,
        retainedNativeTurnIds?: ReadonlyArray<string>,
      ) =>
        Effect.gen(function* () {
          const updatedAt = yield* DateTime.now;
          state.providerThread = { ...state.providerThread, ...patch, updatedAt };
          yield* emit({
            type: "provider_thread.updated",
            driver,
            providerThread: state.providerThread,
            ...(retainedNativeTurnIds === undefined ? {} : { retainedNativeTurnIds }),
          });
        });

      const itemOrdinal = (turn: ActivePiTurn, nativeItemId: string): number => {
        const existing = turn.itemOrdinals.get(nativeItemId);
        if (existing !== undefined) return existing;
        const ordinal = turn.itemPosition.nextOrdinal++;
        turn.itemOrdinals.set(nativeItemId, ordinal);
        return ordinal;
      };

      const replaceFailedConnection = Effect.fnUntraced(function* (error: PiRpcError) {
        // A rejected command still has a usable transport. Stop, cancellation and
        // a timed-out session switch must keep the original process retired.
        if (
          closed ||
          stopRequested ||
          unsolicitedActivityDetected ||
          (error.operation !== "read" && error.operation !== "write")
        )
          return yield* error;
        yield* Queue.fail(connection.events, error);
        yield* Scope.close(started.scope, Exit.void);
        yield* sessionEventPermit.withPermits(1)(
          Effect.gen(function* () {
            yield* cancelPendingPrompts(yield* DateTime.now);
            customAnswerFollowUps.clear();
            outOfTurnExtensionErrors.length = 0;
            asyncRuns.clear();
            openTools.clear();
            closedTools.clear();
            latestAsyncRuns = [];
            stepPlanMode = undefined;
            modelsDiscovered = false;
            listedModels.clear();
            modelContextWindows.clear();
          }),
        );
        if (closed || stopRequested) return yield* error;
        started = yield* startConnection().pipe(Effect.mapError(() => error));
        connection = started.connection;
        failedOpeningEnd = undefined;
        if (closed || stopRequested) {
          yield* connection.terminate;
          return yield* error;
        }
      });

      const request = Effect.fnUntraced(function* (
        record: PiRpcRecord,
        timeoutMs = PI_REQUEST_TIMEOUT_MS,
      ) {
        if (!initialActivationPending || initialRequestStarted)
          return yield* connection.request(record, timeoutMs);
        initialRequestStarted = true;
        return yield* connection.request(record, timeoutMs).pipe(
          Effect.catchTags({
            PiRpcError: Effect.fn("PiAdapter.recoverSpawnSession")(function* (error: PiRpcError) {
              yield* replaceFailedConnection(error);
              return yield* connection.request(record, timeoutMs);
            }),
          }),
          Effect.ensuring(
            Effect.gen(function* () {
              initialActivationPending = false;
              yield* Deferred.succeed(initialActivationDone, undefined);
            }),
          ),
        );
      });

      const rememberModelContextWindow = (model: unknown): number | null => {
        const provider = recordString(model, "provider");
        const id = recordString(model, "id");
        const capacity = nonNegativeInteger(model, "contextWindow");
        if (provider !== undefined && id !== undefined && capacity !== undefined && capacity > 0) {
          modelContextWindows.set(`${provider}/${id}`, capacity);
          return capacity;
        }
        return null;
      };

      const lifecycleRequest = (record: PiRpcRecord) =>
        request(record, PI_SESSION_TIMEOUT_MS).pipe(
          // A local timeout does not cancel Pi's lifecycle hook. Retire the
          // process before fallback can race its eventual switch/new-session.
          Effect.tapError((error) =>
            Effect.logWarning("Pi session lifecycle request failed", {
              providerSessionId: input.providerSessionId,
              operation: record["type"],
              errorTag: error._tag,
            }),
          ),
          Effect.catchTags({
            PiRpcTimeoutError: (error) =>
              connection.terminate.pipe(Effect.andThen(Effect.fail(error))),
          }),
          Effect.onInterrupt(() => connection.terminate),
        );

      // The pump must see the replacement before reporting the old transport's death.
      const registerSession = (record: PiRpcRecord) =>
        Effect.acquireUseRelease(
          Deferred.make<void>().pipe(
            Effect.tap((gate) =>
              Effect.sync(() => {
                registrationLifecycle = gate;
              }),
            ),
          ),
          () =>
            lifecycleRequest(record).pipe(
              Effect.tapError((error) =>
                error._tag === "PiRpcError"
                  ? replaceFailedConnection(error).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          (gate) =>
            Effect.suspend(() => {
              registrationLifecycle = null;
              return Deferred.succeed(gate, undefined);
            }),
        );

      const tokenUsageFromStats = (
        stats: unknown,
        fallbackUsedTokens: number | null,
        updatedAt: DateTime.Utc,
      ): OrchestrationV2ProviderTurnTokenUsage | undefined => {
        const contextUsage = recordField(stats, "contextUsage");
        const maxTokens = nonNegativeInteger(contextUsage, "contextWindow");
        const usedTokens =
          nonNegativeInteger(contextUsage, "tokens") ?? fallbackUsedTokens ?? undefined;
        if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0)
          return undefined;

        const totals = recordField(stats, "tokens");
        const inputTokens = nonNegativeInteger(totals, "input");
        const cachedInputTokens = nonNegativeInteger(totals, "cacheRead");
        const outputTokens = nonNegativeInteger(totals, "output");
        return {
          usedTokens,
          maxTokens,
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          updatedAt: DateTime.formatIso(updatedAt),
        };
      };

      /**
       * Pi only reports context usage through `get_session_stats`, so the
       * settled turn carries it on the base's per-turn `tokenUsage` (#8144).
       * Usage is secondary telemetry: the request is bounded and a provider
       * version without stats simply leaves the turn without a report, which
       * keeps the meter on the last turn that had one.
       */
      const readTokenUsage = (fallbackUsedTokens: number | null, updatedAt: DateTime.Utc) =>
        request({ type: "get_session_stats" }, 2_000).pipe(
          Effect.map((stats) => tokenUsageFromStats(stats, fallbackUsedTokens, updatedAt)),
          Effect.orElseSucceed(() => undefined),
        );

      /**
       * Pi attaches the current message's cumulative usage to every streaming
       * update (0.84.2+). Emit it on the running turn only when the total
       * changes, so the meter moves live without a burst of no-op updates.
       */
      const reportLiveUsage = (turn: ActivePiTurn, usage: unknown) =>
        Effect.gen(function* () {
          const usedTokens = nonNegativeInteger(usage, "totalTokens");
          if (
            usedTokens === undefined ||
            usedTokens === 0 ||
            usedTokens === turn.lastLiveUsedTokens ||
            contextWindow === null ||
            contextWindow === 0
          ) {
            return;
          }
          turn.lastLiveUsedTokens = usedTokens;
          const inputTokens = nonNegativeInteger(usage, "input");
          const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
          const outputTokens = nonNegativeInteger(usage, "output");
          const updatedAt = yield* DateTime.now;
          yield* emit({
            type: "provider_turn.updated",
            driver,
            threadId: turn.turnInput.threadId,
            providerTurn: {
              ...turn.providerTurn,
              ...piGenerationField(turn),
              tokenUsage: {
                usedTokens,
                maxTokens: contextWindow,
                ...(inputTokens === undefined ? {} : { inputTokens }),
                ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
                ...(outputTokens === undefined ? {} : { outputTokens }),
                updatedAt: DateTime.formatIso(updatedAt),
              },
            },
          });
        });

      const baseItemFields = (
        turn: ActivePiTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
        updatedAt: DateTime.Utc,
        parentNativeItemId?: string,
        nativeRefId = nativeItemId,
      ) => ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver,
          nativeItemId,
        }),
        ...turn.itemPosition.ids,
        nodeId: idAllocator.derive.nodeFromProviderItem({
          driver,
          nativeItemId,
        }),
        nativeItemRef: providerRef(nativeRefId),
        parentItemId:
          parentNativeItemId === undefined
            ? null
            : idAllocator.derive.turnItemFromProviderItem({
                driver,
                nativeItemId: parentNativeItemId,
              }),
        ordinal: itemOrdinal(turn, nativeItemId),
        startedAt,
        updatedAt,
      });

      const emitItemNode = (
        turn: ActivePiTurn,
        nativeItemId: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
        parentNativeItemId?: string,
        nativeRefId = nativeItemId,
      ) =>
        emit({
          type: "node.updated",
          driver,
          node: {
            id: idAllocator.derive.nodeFromProviderItem({
              driver,
              nativeItemId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId:
              parentNativeItemId === undefined
                ? turn.turnInput.rootNodeId
                : idAllocator.derive.nodeFromProviderItem({
                    driver,
                    nativeItemId: parentNativeItemId,
                  }),
            rootNodeId: turn.turnInput.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: providerRef(nativeRefId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });

      const emitProviderRetry = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        providerRetry: PiProviderRetryState,
        status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
        updatedAt: DateTime.Utc,
      ) {
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: makeProviderRetryTurnItem({
            driver,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: turn.turnInput.rootNodeId,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: providerRetry.itemOrdinal,
            failure: providerRetry.failure,
            retry: providerRetry.retry,
            status,
            startedAt: providerRetry.startedAt,
            updatedAt,
          }),
        });
      });

      const compactionNativeItemId = (turn: ActivePiTurn): string =>
        `compaction:${turn.providerTurn.id}:${turn.itemPosition.nextOrdinal}`;

      const emitCompaction = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        compaction: PiCompactionState,
        status: PiCompactionStatus,
        details: {
          readonly summary?: string;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        } = {},
      ) {
        const emittedAt = yield* DateTime.now;
        const completedAt = status === "running" ? null : emittedAt;
        yield* emitItemNode(
          turn,
          compaction.nativeItemId,
          "system",
          status,
          compaction.startedAt,
          completedAt,
        );
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
            status,
            title: compactionTitle(status),
            completedAt,
            type: "compaction",
            driver,
            ...details,
          },
        });
      });

      // ── streaming text / reasoning ────────────────────────

      const emitStreamItem = (
        turn: ActivePiTurn,
        item: PiStreamItemState,
        status: "running" | "completed" | "cancelled",
      ) =>
        Effect.gen(function* () {
          const streaming = status === "running";
          const emittedAt = yield* DateTime.now;
          item.publishedText = item.text;
          const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
          yield* emitItemNode(
            turn,
            item.nativeItemId,
            item.kind,
            status,
            item.startedAt,
            streaming ? null : emittedAt,
          );
          if (item.kind === "assistant_message") {
            const messageId = idAllocator.derive.messageFromProviderItem({
              driver,
              nativeItemId: item.nativeItemId,
            });
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...base,
                status,
                title: null,
                completedAt: streaming ? null : emittedAt,
                type: "assistant_message",
                messageId,
                text: item.text,
                streaming,
              },
            });
            yield* emit({
              type: "message.updated",
              driver,
              message: {
                id: messageId,
                threadId: turn.turnInput.threadId,
                runId: turn.turnInput.runId,
                nodeId: idAllocator.derive.nodeFromProviderItem({
                  driver,
                  nativeItemId: item.nativeItemId,
                }),
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: item.startedAt,
                updatedAt: emittedAt,
              },
            });
            return;
          }
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...base,
              status,
              title: null,
              completedAt: streaming ? null : emittedAt,
              type: "reasoning",
              text: item.text,
              streaming,
            },
          });
        });

      const scheduleStreamFlush = (turn: ActivePiTurn, item: PiStreamItemState) =>
        Effect.gen(function* () {
          if (item.flushScheduled || item.completed) return;
          item.flushScheduled = true;
          yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                item.flushScheduled = false;
                // Tool-use steps can have an empty or whitespace-only text part.
                return item.completed ||
                  item.publishedText === item.text ||
                  item.text.trim().length === 0
                  ? Effect.void
                  : emitStreamItem(turn, item, "running");
              }),
            ),
            Effect.forkIn(scope),
          );
        });

      const streamItemId = (
        turn: ActivePiTurn,
        contentIndex: number | string,
        kind: PiStreamItemState["kind"],
      ) =>
        `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}${kind === "reasoning" ? ":thinking" : ""}`;

      const streamItemFor = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        kind: PiStreamItemState["kind"],
        contentIndex: number | string,
      ) {
        const nativeItemId = streamItemId(turn, contentIndex, kind);
        const existing = turn.streamItems.get(nativeItemId);
        if (existing !== undefined) return existing;
        const startedAt = yield* DateTime.now;
        const item: PiStreamItemState = {
          nativeItemId,
          kind,
          text: "",
          completed: false,
          flushScheduled: false,
          publishedText: undefined,
          sentParagraph: false,
          startedAt,
        };
        turn.streamItems.set(nativeItemId, item);
        return item;
      });

      const completeStreamItem = (turn: ActivePiTurn, item: PiStreamItemState, text?: string) =>
        Effect.suspend(() => {
          if (item.completed) return Effect.void;
          item.completed = true;
          if (text !== undefined && text.length > 0) item.text = text;
          // A block that was shown and then started again empty still replaces what it showed.
          return item.text.trim().length === 0 && item.publishedText === undefined
            ? Effect.void
            : emitStreamItem(turn, item, "completed");
        });

      const completeOpenStreamItems = (turn: ActivePiTurn) =>
        Effect.forEach(
          Array.from(turn.streamItems.values()).filter((item) => !item.completed),
          (item) => completeStreamItem(turn, item),
          { discard: true },
        );

      const withdrawBlock = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        item: PiStreamItemState,
      ) {
        if (item.completed && item.publishedText === "") return;
        item.completed = true;
        item.text = "";
        if (item.publishedText !== undefined) yield* emitStreamItem(turn, item, "cancelled");
      });

      // Pi's RPC message_end replaces the partial message, even after text_end.
      // Keep the partial stream on abort or failure, where the snapshot can be empty.
      const finishAssistantMessage = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        content: unknown,
      ) {
        if (!Array.isArray(content)) return yield* completeOpenStreamItems(turn);
        const remaining = new Set(turn.streamItems.values());
        let lastOrdinal = -1;
        for (const [index, block] of content.entries()) {
          const type = recordString(block, "type");
          if (type !== "text" && type !== "thinking") continue;
          if (type === "thinking" && recordField(block, "redacted") === true) continue;
          const text = recordString(block, type);
          if (!text?.trim()) continue;
          const kind = type === "text" ? "assistant_message" : "reasoning";
          let item = yield* streamItemFor(turn, kind, index);
          // The server fixes a row's position on first publication. If a missing
          // block came before this one, retire the old row and append in order.
          if (itemOrdinal(turn, item.nativeItemId) < lastOrdinal) {
            item = yield* streamItemFor(turn, kind, `final:${index}`);
          }
          lastOrdinal = itemOrdinal(turn, item.nativeItemId);
          remaining.delete(item);
          if (item.completed && item.publishedText === text) continue;
          item.text = text;
          item.completed = true;
          yield* emitStreamItem(turn, item, "completed");
        }
        for (const item of remaining) yield* withdrawBlock(turn, item);
      });

      // Pi usually ends a failed message before announcing the retry, or can retry while
      // a block of that message is still open. Only that message is written again, even if
      // an earlier tool round also had text.
      const withdrawFailedReply = Effect.fnUntraced(function* (turn: ActivePiTurn) {
        const failedItems = [...turn.streamItems.values()];
        if (
          !turn.replyCutShort &&
          turn.failure === null &&
          failedItems.every((item) => item.completed)
        )
          return;
        turn.replyCutShort = false;
        for (const item of failedItems) yield* withdrawBlock(turn, item);
      });

      // ── tools ─────────────────────────────────────────────

      /**
       * Step Code keeps its to-do list through tools. `task_update` and `task_list` return the
       * whole list; `task_create` returns only the task it added.
       */
      const emitStepTasks = Effect.fnUntraced(function* (turn: ActivePiTurn, event: PiRpcRecord) {
        const toolCallId = recordString(event, "toolCallId");
        const details = recordField(event["result"], "details");
        const listed = Array.isArray(details)
          ? details
          : (recordField(details, "plan") ?? recordField(details, "tasks"));
        if (Array.isArray(listed)) {
          stepTasks.clear();
          for (const task of listed) {
            const id = recordString(task, "id");
            const text = recordString(task, "subject")?.trim();
            if (id !== undefined && text)
              stepTasks.set(id, { text, status: recordString(task, "status") ?? "pending" });
          }
        } else {
          const id = recordString(details, "id");
          const text = recordString(details, "subject")?.trim();
          if (id === undefined || !text) return;
          const args = toolCallId === undefined ? undefined : turn.toolArgs.get(toolCallId);
          const startsList = recordString(args, "newPlan") !== undefined || id === "1";
          if (startsList) stepTasks.clear();
          // A reopened chat learns its earlier tasks from the next update.
          else if (stepTasks.size === 0) return;
          stepTasks.set(id, { text, status: recordString(details, "status") ?? "pending" });
        }
        const steps = Array.from(stepTasks, ([id, task]) => ({
          id: `${turn.providerTurn.id}:task:${id}`,
          text: task.text,
          status:
            task.status === "completed"
              ? ("completed" as const)
              : task.status === "in_progress"
                ? ("running" as const)
                : ("pending" as const),
        }));
        const emittedAt = yield* DateTime.now;
        const nativeId = `tasks:${turn.providerTurn.id}`;
        const base = baseItemFields(turn, nativeId, emittedAt, emittedAt);
        turn.taskPlanId ??= yield* idAllocator.allocate.plan({
          driver,
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
        });
        const planId = turn.taskPlanId;
        yield* emitItemNode(turn, nativeId, "todo_list", "completed", emittedAt, emittedAt);
        yield* emit({
          type: "plan.updated",
          driver,
          plan: {
            id: planId,
            threadId: base.threadId,
            runId: base.runId,
            nodeId: base.nodeId,
            kind: "todo_list",
            status: steps.every((step) => step.status === "completed") ? "completed" : "active",
            steps,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...base,
            status: "completed",
            completedAt: emittedAt,
            type: "todo_list",
            title: null,
            planId,
            steps,
          },
        });
      });

      // Model-supplied ids can repeat, even within a turn. Keep the wire id for RPC
      // updates and approvals, and give each execution its own node and row.
      const toolItem = (turn: ActivePiTurn, callId: string): PiToolItem => {
        const existing = turn.toolItems.get(callId);
        if (existing !== undefined) return existing;
        const item = { id: `${turn.turnInput.attemptId}:tool:${turn.nextToolOrdinal++}` };
        turn.toolItems.set(callId, item);
        return item;
      };

      const emitToolItem = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        event: PiRpcRecord,
        phase: "start" | "update" | "end",
      ) {
        const toolCallId = recordString(event, "toolCallId");
        const toolName = recordString(event, "toolName") ?? "tool";
        if (toolCallId === undefined) return;
        if (phase === "start") closedTools.delete(toolCallId);
        if (phase === "start" && !openTools.has(toolCallId) && turn.toolStartedAt.has(toolCallId)) {
          turn.toolItems.delete(toolCallId);
          turn.toolStartedAt.delete(toolCallId);
          turn.toolArgs.delete(toolCallId);
        }
        if (phase === "end") openTools.delete(toolCallId);
        else openTools.set(toolCallId, turn);
        if (phase === "start") {
          turn.toolArgs.set(toolCallId, event["args"]);
        }
        const args = event["args"] ?? turn.toolArgs.get(toolCallId);
        const emittedAt = yield* DateTime.now;
        const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
        turn.toolStartedAt.set(toolCallId, startedAt);
        const completed = phase === "end";
        const isError = event["isError"] === true;
        // The list itself shows these; only one that failed gets a row of its own.
        if (
          stepCode &&
          STEP_TASK_TOOLS.has(toolName) &&
          recordString(event, "parentToolCallId") === undefined &&
          !(completed && isError)
        ) {
          if (completed) yield* emitStepTasks(turn, event);
          return;
        }
        const resultRecord = completed ? event["result"] : event["partialResult"];
        const outputText = contentText(recordField(resultRecord, "content"));
        // A Stop aborts in-flight tools, and pi reports those as error ends.
        // Present them as interrupted (matching the run) rather than failed.
        const status = completed
          ? isError
            ? turn.interrupted
              ? "interrupted"
              : "failed"
            : "completed"
          : "running";
        // A background child can outlive its caller. Bind it at its first event,
        // even an update, before another execution can reuse the caller's id.
        const item = toolItem(turn, toolCallId);
        const parentCallId = recordString(event, "parentToolCallId");
        if (parentCallId !== undefined) item.parent ??= toolItem(turn, parentCallId).id;
        const { id: itemId, parent } = item;
        const base = baseItemFields(turn, itemId, startedAt, emittedAt, parent, toolCallId);
        yield* emitItemNode(
          turn,
          itemId,
          "tool_call",
          status,
          startedAt,
          completed ? emittedAt : null,
          parent,
          toolCallId,
        );
        const shared = {
          ...base,
          status,
          completedAt: completed ? emittedAt : null,
        } as const;
        if (stepCode && toolName === "exit_plan_mode" && completed && !isError) {
          const details = recordField(resultRecord, "details");
          const markdown = recordString(details, "planContents");
          if (recordString(details, "outcome") === "external_approval_required" && markdown) {
            const planId = yield* idAllocator.allocate.plan({
              driver,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
            });
            const planNativeId = `${itemId}:proposal`;
            const planBase = baseItemFields(turn, planNativeId, startedAt, emittedAt);
            yield* emitItemNode(turn, planNativeId, "plan", "completed", startedAt, emittedAt);
            yield* emit({
              type: "plan.updated",
              driver,
              plan: {
                id: planId,
                threadId: planBase.threadId,
                runId: planBase.runId,
                nodeId: planBase.nodeId,
                kind: "proposed_plan",
                // Waits for the user, who carries it out or asks for changes.
                status: "active",
                markdown,
              },
            });
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...planBase,
                status: "completed",
                completedAt: emittedAt,
                type: "proposed_plan",
                title: null,
                planId,
                markdown,
                streaming: false,
              },
            });
          }
        }
        if (
          toolName === "bash" ||
          toolName === "powershell" ||
          (stepCode && toolName === "run_command")
        ) {
          const exitCode =
            recordNumber(recordField(resultRecord, "structuredContent"), "exit_code") ??
            recordNumber(recordField(resultRecord, "details"), "exitCode") ??
            recordNumber(
              recordField(recordField(resultRecord, "details"), "execution"),
              "exitCode",
            );
          const turnItem = {
            ...shared,
            title: toolName,
            type: "command_execution" as const,
            input: recordString(args, "command") ?? "",
            ...(outputText.length > 0 ? { output: outputText } : {}),
            ...(exitCode === undefined ? {} : { exitCode }),
          };
          if (completed) delete item.openItem;
          else if (parent === undefined) item.openItem = turnItem;
          yield* emit({ type: "turn_item.updated", driver, turnItem });
          return;
        }
        if (
          toolName === "edit" ||
          toolName === "write" ||
          (stepCode && isStepFileChangeTool(toolName))
        ) {
          const changes =
            toolName === "apply_patch"
              ? stepPatchChanges(recordString(args, "input") ?? "")
              : undefined;
          const fileName =
            changes?.[0]?.path ?? recordString(args, "path") ?? recordString(args, "file_path");
          if (fileName !== undefined) {
            // edit reports a unified patch in its result details; write only
            // carries the new content in its args. A failed call keeps its error.
            const diffStr =
              recordString(recordField(resultRecord, "details"), "patch") ??
              stepPatchDiff(recordField(resultRecord, "details")) ??
              (isError && outputText.trim().length > 0 ? outputText : undefined);
            const newStr =
              toolName === "write" || toolName === "write_file"
                ? recordString(args, "content")
                : stepCode && toolName === "edit_file"
                  ? recordString(args, "replace")
                  : undefined;
            const turnItem = {
              ...shared,
              title: toolName,
              type: "file_change" as const,
              fileName,
              ...(diffStr === undefined ? {} : { diffStr }),
              ...(newStr === undefined ? {} : { newStr }),
              ...(changes === undefined ? {} : { changes }),
            };
            if (completed) delete item.openItem;
            else if (parent === undefined) item.openItem = turnItem;
            yield* emit({ type: "turn_item.updated", driver, turnItem });
            return;
          }
        }
        const output = piToolOutput(resultRecord, toolName);
        const readPath =
          toolName === "read" || (stepCode && toolName === "read_file")
            ? (recordString(args, "path") ?? recordString(args, "file_path"))
                ?.replace(/^@/, "")
                .trim()
            : undefined;
        const viewedImagePath =
          readPath &&
          readPath.length <= 4096 &&
          !/[\r\n]/.test(readPath) &&
          isWorkspaceImagePreviewPath(readPath)
            ? readPath
            : undefined;
        const turnItem = {
          ...shared,
          title: toolName,
          type: "dynamic_tool" as const,
          ...mcpToolPresentation({ toolName }),
          toolName,
          input: args ?? {},
          ...(output === undefined ? {} : { output }),
          ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
        };
        if (completed) delete item.openItem;
        else if (parent === undefined && toolName !== "subagent") item.openItem = turnItem;
        yield* emit({ type: "turn_item.updated", driver, turnItem });
        if (toolName === "subagent") {
          turn.usage.hasSubagents = true;
          yield* emitSubagentTasks(
            turn,
            toolCallId,
            itemId,
            resultRecord,
            status,
            isError ? outputText : "",
          );
        }
      });

      const publishSubagent = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        parentItemId: string,
        subagentNativeId: string,
        nativeTaskRefId: string,
        { agent, description, task, model }: OpenPiSubagent,
        status: OrchestrationV2Subagent["status"],
        outputText: string,
      ) {
        const emittedAt = yield* DateTime.now;
        const parentNodeId = idAllocator.derive.nodeFromProviderItem({
          driver,
          nativeItemId: parentItemId,
        });
        const finished = status !== "running" && status !== "pending" && status !== "waiting";
        const subagentId = idAllocator.derive.nodeFromProviderItem({
          driver,
          nativeItemId: subagentNativeId,
        });
        const startedAt = turn.toolStartedAt.get(subagentNativeId) ?? emittedAt;
        turn.toolStartedAt.set(subagentNativeId, startedAt);
        const progress =
          !finished && outputText.length > 0 ? { progress: outputText.slice(0, 200) } : {};
        const resultText = finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null;
        yield* emit({
          type: "subagent.updated",
          driver,
          subagent: {
            id: subagentId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId: options.instanceId,
            providerThreadId: turn.turnInput.providerThread.id,
            childThreadId: null,
            nativeTaskRef: providerRef(nativeTaskRefId),
            prompt: task,
            title: description ?? agent,
            model,
            nativeType: agent,
            status,
            ...progress,
            result: resultText,
            startedAt,
            completedAt: finished ? emittedAt : null,
            updatedAt: emittedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...baseItemFields(
              turn,
              subagentNativeId,
              startedAt,
              emittedAt,
              undefined,
              nativeTaskRefId,
            ),
            status,
            title: description ?? agent,
            completedAt: finished ? emittedAt : null,
            type: "subagent",
            subagentId,
            origin: "provider_native",
            driver,
            providerInstanceId: options.instanceId,
            childThreadId: null,
            prompt: task,
            ...progress,
            result: resultText,
          },
        });
      });

      // A delegated task waits for its provider's next wake when its roster empties.
      // Reuse the member's native item id so that its card and its roster entry count once.
      const asyncRoster = (state: PiThreadState) =>
        [...asyncRuns.values()].flatMap((run) => {
          if (run.turn.turnInput.providerThread.id !== state.providerThread.id) return [];
          if (run.reported && run.members.size === 0)
            return [
              { kind: "subagent" as const, taskId: run.toolCallId, description: "Pi workflow" },
            ];
          return [...run.members].map(([id, description]) => ({
            kind: "subagent" as const,
            taskId: `${run.toolCallId}:subagent:${id}`,
            description,
          }));
        });

      const publishIdleRoster = Effect.fnUntraced(function* () {
        const state = threadState;
        if (!state || state.activeTurn || closed || stopRequested) return;
        const pendingBackgroundTasks = asyncRoster(state);
        state.providerThread = {
          ...state.providerThread,
          pendingBackgroundTasks,
          updatedAt: yield* DateTime.now,
        };
        // The run subscriber can close as soon as the last member settles.
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: state.providerThread,
          sessionScoped: true,
        });
      });

      const releaseAsyncHolds = Effect.fnUntraced(function* (only?: AsyncPiRun) {
        let released = false;
        for (const [id, run] of asyncRuns) {
          if (run.awaitingWake && (!only || run === only)) {
            asyncRuns.delete(id);
            released = true;
          }
        }
        if (released) yield* publishIdleRoster();
      });

      const updateAsyncRun = Effect.fnUntraced(function* (
        runId: string,
        tracked: AsyncPiRun,
        run: unknown,
      ) {
        if (tracked.awaitingWake) return;
        tracked.reported = true;
        let working = false;
        let changed = false;
        const status = piAsyncSubagentStatus(recordString(run, "state"));
        const terminal =
          status && status !== "pending" && status !== "running" && status !== "waiting";
        const previousMembers =
          terminal && threadState?.activeTurn === null ? new Map(tracked.members) : undefined;
        const children = recordField(run, "children");
        for (const child of Array.isArray(children) ? children : []) {
          const id = recordString(child, "id");
          const agent = recordString(child, "agent");
          const reported = piAsyncSubagentStatus(recordString(child, "state"));
          // A chain that ended early leaves its later steps queued. They never start.
          const status = terminal && reported === "pending" ? "cancelled" : reported;
          if (recordString(child, "kind") !== "step" || !id || !agent || !status) continue;
          if (status === "running" || status === "pending" || status === "waiting") working = true;
          const model = recordString(child, "model") ?? null;
          const previous = tracked.emitted.get(id);
          if (previous?.status === status && previous.agent === agent && previous.model === model)
            continue;
          if (status === "running" || status === "pending" || status === "waiting")
            tracked.members.set(id, agent);
          else tracked.members.delete(id);
          changed = true;
          tracked.emitted.set(id, { status, agent, model });
          yield* publishSubagent(
            tracked.turn,
            tracked.toolItemId,
            `${tracked.toolItemId}:subagent:${id}`,
            `${tracked.toolCallId}:subagent:${id}`,
            { agent, task: "", model },
            status,
            "",
          );
        }
        // The last step may still be running in the first settled workflow snapshot.
        if (working || !terminal) {
          if (changed) yield* publishIdleRoster();
          return;
        }
        if (threadState?.activeTurn !== null || closed || stopRequested) {
          asyncRuns.delete(runId);
          return;
        }
        // An idle parent gets a batched wake shortly after the final status.
        tracked.awaitingWake = true;
        if (previousMembers)
          for (const [id, name] of previousMembers) tracked.members.set(id, name);
        yield* Effect.sleep(Duration.seconds(5)).pipe(
          Effect.andThen(sessionEventPermit.withPermits(1)(releaseAsyncHolds(tracked))),
          Effect.forkIn(scope),
        );
      });

      const publishLaneTask = (
        run: AsyncPiRun,
        index: number,
        task: OpenPiSubagent,
        status: OrchestrationV2Subagent["status"],
        outputText = "",
      ) =>
        publishSubagent(
          run.turn,
          run.toolItemId,
          `${run.toolItemId}:subagent:${index}`,
          `${run.toolCallId}:subagent:${index}`,
          task,
          status,
          outputText,
        );

      /** Step Code answers a background `subagent` call at once; its lane works on. */
      const openStepLane = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        toolCallId: string,
        parentItemId: string,
        laneId: string,
        results: ReadonlyArray<unknown>,
      ) {
        const run = {
          turn,
          toolCallId,
          toolItemId: parentItemId,
          members: new Map<string, string>(),
          emitted: new Map<string, AsyncPiStep>(),
          reported: true,
          lane: new Map<number, { task: OpenPiSubagent; answer?: string }>(),
        };
        asyncRuns.set(laneId, run);
        for (const [index, result] of results.entries()) {
          const task = stepLaneTask(result);
          run.lane.set(index, { task });
          run.members.set(`${index}`, task.description ?? task.agent);
          yield* publishLaneTask(run, index, task, "running");
        }
      });

      const reportStepGoal = Effect.fnUntraced(function* (state: PiThreadState, data: unknown) {
        const goal = stepGoal(data);
        const shown = state.providerThread.goal ?? null;
        if (goal === undefined) return;
        state.goal = goal;
        if (
          shown?.status === goal?.status &&
          shown?.objective === goal?.objective &&
          shown?.tokensUsed === goal?.tokensUsed &&
          shown?.tokenBudget === goal?.tokenBudget
        )
          return;
        state.providerThread = {
          ...state.providerThread,
          goal,
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: state.providerThread,
          ...(state.activeTurn === null ? { sessionScoped: true } : {}),
        });
      });

      /** One task of a lane answered. The last one stays open until the lane says it ended. */
      const handleLaneAnswer = Effect.fnUntraced(function* (data: unknown) {
        const run = asyncRuns.get(recordString(data, "laneId") ?? "");
        const index = recordNumber(data, "taskIndex");
        const answer = recordString(data, "output");
        if (
          !run?.lane ||
          index === undefined ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          answer === undefined
        )
          return;
        // A chain can answer a later step without reporting any of the steps in between.
        const task = run.lane.get(index)?.task ?? stepLaneTask(data);
        run.lane.set(index, { task, answer });
        if (run.members.size < 2 || !run.members.delete(`${index}`)) return;
        yield* publishLaneTask(run, index, task, "completed", answer);
        yield* publishIdleRoster();
      });

      /** Closes the rows of a lane that ended. False when the message is no such end. */
      const handleLaneEnd = Effect.fnUntraced(function* (message: unknown) {
        const details = recordField(message, "details");
        const laneId = recordString(details, "agentId") ?? "";
        const run = asyncRuns.get(laneId);
        const results = recordField(details, "results");
        const status = recordString(details, "status");
        if (!run?.lane || status === "running" || !Array.isArray(results)) return false;
        const detail = recordString(details, "detail") ?? "";
        // A failed step may appear only in the final results. Also settle every
        // task we already showed if the final list ends early.
        for (const index of new Set([...results.keys(), ...run.lane.keys()])) {
          const entry = run.lane.get(index);
          const result = results[index];
          const reported = recordString(result, "status");
          if (entry === undefined && reported === undefined) continue;
          const task = entry?.task ?? stepLaneTask(result);
          const answer = entry?.answer;
          const ended = stepLaneTaskStatus(reported ?? status);
          yield* publishLaneTask(
            run,
            index,
            task,
            ended,
            (ended === "completed" ? answer : undefined) ??
              stepLaneFailure(detail, index, task.agent) ??
              answer ??
              "",
          );
        }
        asyncRuns.delete(laneId);
        yield* publishIdleRoster();
        return true;
      });

      const updateAsyncSubagents = Effect.fnUntraced(function* (event: PiRpcRecord) {
        const lines = recordField(event, "widgetLines");
        if (!Array.isArray(lines)) return;
        for (const line of lines) {
          if (typeof line !== "string" || !line.startsWith(PI_SUBAGENT_ASYNC_PREFIX)) continue;
          const snapshot = Option.getOrUndefined(
            decodeSessionLine(line.slice(PI_SUBAGENT_ASYNC_PREFIX.length)),
          );
          if (recordString(snapshot, "kind") !== "pi-subagents.async-status-snapshot") continue;
          const runs = recordField(snapshot, "runs");
          if (!Array.isArray(runs)) continue;
          if (recordNumber(snapshot, "version") !== 1) continue;
          const known = runs.filter(
            (run) => piAsyncSubagentStatus(recordString(run, "state")) !== undefined,
          );
          latestAsyncRuns = threadState?.activeTurn || pendingWake ? known : [];
          for (const run of known) {
            const id = recordString(run, "id");
            const owner = id ? asyncRuns.get(id) : undefined;
            if (owner && id) yield* updateAsyncRun(id, owner, run);
          }
        }
      });

      /**
       * Observe the result shape from Pi's official example subagent extension.
       * The extension runs children with --no-session, so these entries are
       * visible in T3's shared subagent UI without inventing a child thread.
       * Unknown or changed result shapes stay ordinary dynamic tool output.
       */
      const emitSubagentTasks = Effect.fnUntraced(function* (
        turn: ActivePiTurn,
        toolCallId: string,
        parentItemId: string,
        resultRecord: unknown,
        toolStatus: "running" | "failed" | "completed" | "interrupted",
        error: string,
      ) {
        const completed = toolStatus !== "running";
        const results = recordField(recordField(resultRecord, "details"), "results");
        const open = turn.openSubagents.get(parentItemId) ?? new Map<string, OpenPiSubagent>();
        if (!Array.isArray(results) && open.size === 0) return;
        const laneId = recordString(recordField(resultRecord, "details"), "agentId");
        if (
          stepCode &&
          toolStatus === "completed" &&
          laneId !== undefined &&
          Array.isArray(results) &&
          recordString(recordField(resultRecord, "details"), "status") === "running"
        ) {
          turn.openSubagents.delete(parentItemId);
          return yield* openStepLane(turn, toolCallId, parentItemId, laneId, results);
        }
        const asyncId = recordString(recordField(resultRecord, "details"), "asyncId");
        if (
          toolStatus === "completed" &&
          asyncId &&
          Array.isArray(results) &&
          results.length === 0 &&
          open.size === 0 &&
          !asyncRuns.has(asyncId)
        ) {
          const tracked: AsyncPiRun = {
            turn,
            toolCallId,
            toolItemId: parentItemId,
            emitted: new Map<string, AsyncPiStep>(),
            members: new Map<string, string>(),
          };
          asyncRuns.set(asyncId, tracked);
          const snapshot = latestAsyncRuns.find((run) => recordString(run, "id") === asyncId);
          if (snapshot !== undefined) yield* updateAsyncRun(asyncId, tracked, snapshot);
          else {
            // Other extensions also use asyncId. Wait for the native status widget briefly
            // before treating an unrecognized launch as ordinary tool output.
            yield* Effect.sleep(Duration.seconds(5)).pipe(
              Effect.andThen(
                sessionEventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    if (asyncRuns.get(asyncId) !== tracked || tracked.reported) return;
                    asyncRuns.delete(asyncId);
                    if (
                      threadState &&
                      !threadState.activeTurn &&
                      threadState.providerThread.id === turn.turnInput.providerThread.id
                    ) {
                      yield* updateProviderThread(threadState, {});
                    }
                  }),
                ),
              ),
              Effect.forkIn(scope),
            );
          }
          return;
        }
        for (const [index, result] of (Array.isArray(results) ? results : []).entries()) {
          const agent = recordString(result, "agent");
          const task = recordString(result, "task");
          if (agent === undefined || task === undefined) continue;
          const stepKey = recordNumber(result, "step") ?? index;
          const nativeTaskRefId = `${toolCallId}:subagent:${stepKey}`;
          const subagentNativeId = `${parentItemId}:subagent:${stepKey}`;
          const finished = completed || recordField(result, "finished") === true;
          const stopReason = recordString(result, "stopReason");
          const interrupted = finished && stopReason === "aborted";
          const failed =
            finished &&
            !interrupted &&
            ((recordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
          const status = interrupted
            ? "interrupted"
            : failed
              ? "failed"
              : finished
                ? "completed"
                : "running";
          const outputText = piSubagentOutput(result, finished);
          const member = {
            agent,
            description: recordString(result, "description") || undefined,
            task,
            model: recordString(result, "model") ?? null,
          };
          if (finished) open.delete(String(stepKey));
          else open.set(String(stepKey), member);
          yield* publishSubagent(
            turn,
            parentItemId,
            subagentNativeId,
            nativeTaskRefId,
            member,
            status,
            outputText,
          );
        }
        if (!completed) {
          if (open.size > 0) turn.openSubagents.set(parentItemId, open);
          return;
        }
        // A thrown launch returns just the tool error, omitting children
        // already published as running. Close those exact rows.
        turn.openSubagents.delete(parentItemId);
        for (const [stepKey, member] of open) {
          yield* publishSubagent(
            turn,
            parentItemId,
            `${parentItemId}:subagent:${stepKey}`,
            `${toolCallId}:subagent:${stepKey}`,
            member,
            toolStatus,
            error,
          );
        }
      });

      // ── extension UI prompts ──────────────────────────────

      const cancelPrompt = (pending: PendingPiPrompt, resolvedAt: DateTime.Utc) =>
        Effect.gen(function* () {
          if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
          yield* connection
            .send({
              type: "extension_ui_response",
              id: pending.nativeRequestId,
              cancelled: true,
            })
            .pipe(Effect.ignore);
          pending.runtimeRequest = {
            ...pending.runtimeRequest,
            status: "cancelled",
            resolvedAt,
          };
          yield* emit({
            type: "runtime_request.updated",
            driver,
            threadId: pending.node.threadId,
            runtimeRequest: pending.runtimeRequest,
          });
          yield* emit({
            type: "node.updated",
            driver,
            node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
          });
          yield* emit({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...pending.turnItem,
              status: "cancelled",
              completedAt: resolvedAt,
              updatedAt: resolvedAt,
            },
          });
        });

      const cancelPendingPrompts = (resolvedAt: DateTime.Utc) =>
        Effect.gen(function* () {
          const pending = Array.from(pendingPrompts.values());
          pendingPrompts.clear();
          yield* Effect.forEach(pending, (prompt) => cancelPrompt(prompt, resolvedAt), {
            discard: true,
          });
        });

      const emitExtensionOutput = Effect.fnUntraced(function* (
        message: string,
        notifyType?: string,
      ) {
        const turn = threadState?.activeTurn;
        const target = turn?.itemPosition ?? threadState?.lastOutput;
        if (!target || !message) return;
        const emittedAt = yield* DateTime.now;
        const turnId = target.ids.providerTurnId;
        const nativeItemId = `${notifyType === undefined ? "custom" : "notify"}:${turnId}:${target.nextOrdinal}`;
        const base = !turn
          ? {
              ...target.ids,
              id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
              nativeItemRef: providerRef(nativeItemId),
              ordinal: target.nextOrdinal++,
              nodeId: null,
              parentItemId: null,
              startedAt: emittedAt,
              updatedAt: emittedAt,
            }
          : baseItemFields(turn, nativeItemId, emittedAt, emittedAt);
        if (turn)
          yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver,
          ...(!turn ? { sessionScoped: true } : {}),
          turnItem: {
            ...base,
            status: "completed",
            completedAt: emittedAt,
            ...(notifyType === undefined
              ? { type: "system_notice" as const, title: null, message }
              : {
                  type: "dynamic_tool" as const,
                  title: "notify",
                  toolName: "notify",
                  input: { message, notifyType },
                }),
          },
        });
      });

      // Pi connects MCP servers beside the first prompt and reports failures once, often before the
      // first turn exists, as extensions do with their own when they load. They wait here for it.
      const heldNotices: Array<{ readonly message: string; readonly notifyType?: string }> = [];
      const showHeldNotices = Effect.fnUntraced(function* () {
        if (!threadState?.activeTurn && !threadState?.lastOutput) return;
        for (const { message, notifyType } of heldNotices.splice(0))
          yield* emitExtensionOutput(message, notifyType);
      });

      // Step Code confirms the access mode SSHCode answered for the user.
      let awaitsStepAccessNotice = false;
      const handleExtensionUiRequest = Effect.fnUntraced(function* (event: PiRpcRecord) {
        const method = recordString(event, "method");
        const nativeRequestId = recordString(event, "id");
        if (method === undefined) return;
        if (stepCode && method === "setStatus" && event["statusKey"] === "plan-mode") {
          stepPlanMode = typeof event["statusText"] === "string";
          return;
        }
        if (stepCode && method === "setStatus") return;
        if (method === "notify") {
          const mcpNotices = piMcpNotices(recordString(event, "message") ?? "", givenMcpServers);
          if (mcpNotices !== undefined) {
            heldNotices.push(...mcpNotices.map((message) => ({ message })));
            return yield* showHeldNotices();
          }
          const message = recordString(event, "message") ?? "";
          const notifyType = recordString(event, "notifyType") ?? "info";
          if (awaitsStepAccessNotice && message.startsWith("Permission mode: ")) {
            awaitsStepAccessNotice = false;
            return;
          }
          // A greeting before the first turn is dropped; what went wrong waits for it.
          if (notifyType !== "info") {
            heldNotices.push({ message, notifyType });
            return yield* showHeldNotices();
          }
          return yield* emitExtensionOutput(message, notifyType);
        }
        if (
          method !== "select" &&
          method !== "confirm" &&
          method !== "input" &&
          method !== "editor"
        ) {
          // Terminal decoration has no matching T3 surface.
          if (stepCode && nativeRequestId !== undefined) {
            // Unrecognized blocking dialogs are cancelled. One-way UI updates ignore responses.
            yield* connection
              .send({
                type: "extension_ui_response",
                id: nativeRequestId,
                cancelled: true,
              })
              .pipe(Effect.ignore);
          } else {
            yield* Effect.logDebug("Ignoring pi extension UI update.", { method });
          }
          return;
        }
        if (nativeRequestId === undefined) return;
        // The user already selected SSHCode's Full access mode. Acknowledge
        // Step's matching startup selector for this session alone.
        const stepFullAccessChoice = "Yes, continue anyway — apply full access for this session";
        if (
          stepCode &&
          input.runtimePolicy.runtimeMode === "full-access" &&
          threadState?.activeTurn == null &&
          method === "select" &&
          recordString(event, "title")?.startsWith("Enable full access?\n\n") &&
          Array.isArray(event["options"]) &&
          event["options"][0] === stepFullAccessChoice
        ) {
          yield* connection.send({
            type: "extension_ui_response",
            id: nativeRequestId,
            value: stepFullAccessChoice,
          });
          awaitsStepAccessNotice = true;
          return;
        }
        // The extension's follow-up input has an empty placeholder; its multi-select input does not.
        const inputTitle =
          method === "input" && event["placeholder"] === ""
            ? (recordString(event, "title") ?? "")
            : "";
        const followUpPrefix = Array.from(customAnswerFollowUps.keys())
          .filter((prefix) => inputTitle.startsWith(prefix))
          .reduce<string | undefined>(
            (longest, prefix) => (prefix.length > (longest?.length ?? -1) ? prefix : longest),
            undefined,
          );
        if (followUpPrefix !== undefined) {
          const queued = customAnswerFollowUps.get(followUpPrefix) ?? [];
          const value = queued.shift() ?? "";
          if (queued.length === 0) customAnswerFollowUps.delete(followUpPrefix);
          yield* connection.send({ type: "extension_ui_response", id: nativeRequestId, value });
          return;
        }
        const approvalTitle = recordString(event, "title") ?? "";
        const approvalKey = `${approvalTitle.length}:${approvalTitle}${recordString(event, "message") ?? ""}`;
        if (method === "confirm" && sessionApprovals.has(approvalKey)) {
          yield* connection.send({
            type: "extension_ui_response",
            id: nativeRequestId,
            confirmed: true,
          });
          return;
        }
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        const createdAt = yield* DateTime.now;
        const timeout = recordNumber(event, "timeout");
        // Pi treats zero as no timeout and negative durations as immediate expiry.
        const expiresAt =
          timeout === undefined || timeout === 0
            ? null
            : DateTime.toEpochMillis(createdAt) + Math.max(0, timeout);
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver,
          ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
          nativeRequestId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const asked = recordString(event, "title") ?? method;
        const title = stepCode
          ? asked.replace(/^((?:Approve|Dangerous) \S+) \[.*\]$/u, "$1")
          : asked;
        const threadId =
          turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? input.threadId;
        const providerThreadId = state?.providerThread.id ?? null;
        const providerTurnId = turn?.providerTurn.id ?? null;
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: providerRef(nativeRequestId),
          kind: method === "confirm" ? "command" : "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.turnInput.runId ?? null,
          parentNodeId: turn?.turnInput.rootNodeId ?? null,
          rootNodeId: turn?.turnInput.rootNodeId ?? nodeId,
          kind: method === "confirm" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
        };
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId,
          runId: turn?.turnInput.runId ?? null,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          parentItemId: null,
          // Runless startup/session-switch requests are normalized into the
          // thread-level ordinal range by TurnItemPositionStore.
          ordinal: turn === null ? 0 : itemOrdinal(turn, nativeRequestId),
          status: "waiting" as const,
          title,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
        };
        const askUser =
          method === "select" && turn !== null
            ? piAskUserSingleSelectQuestion(nativeRequestId, title, event, turn.toolArgs)
            : undefined;
        const turnItem: OrchestrationV2TurnItem =
          method === "confirm"
            ? {
                ...itemBase,
                type: "approval_request",
                requestId,
                requestKind: piApprovalRequestKind(asked, stepCode),
                prompt:
                  (stepCode
                    ? stepApprovalPrompt(title, recordString(event, "message"), turn?.toolArgs)
                    : undefined) ?? piApprovalPrompt(title, recordString(event, "message")),
              }
            : {
                ...itemBase,
                type: "user_input_request",
                requestId,
                questions: [askUser?.question ?? piQuestion(nativeRequestId, method, title, event)],
              };
        const pending: PendingPiPrompt = {
          nativeRequestId,
          method,
          questionId: nativeRequestId,
          approvalKey,
          expiresAt,
          expirationFiber: null,
          runtimeRequest,
          node,
          turnItem,
          customAnswerRoute: askUser?.customAnswerRoute,
        };
        pendingPrompts.set(String(requestId), pending);
        yield* emit({
          type: "runtime_request.updated",
          driver,
          threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver, node });
        yield* emit({ type: "turn_item.updated", driver, turnItem });
        if (expiresAt !== null) {
          const now = yield* DateTime.now;
          pending.expirationFiber = yield* Effect.sleep(
            Duration.millis(Math.max(0, expiresAt - DateTime.toEpochMillis(now))),
          ).pipe(
            Effect.andThen(
              Queue.offer(connection.events, {
                type: "t3.ui_request_expired",
                requestId: String(requestId),
                pending,
              }),
            ),
            Effect.asVoid,
            Effect.forkIn(scope),
          );
        }
      });

      const emitExtensionError = Effect.fnUntraced(function* (event: PiRpcRecord) {
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        if (turn === null) {
          outOfTurnExtensionErrors.push(event);
          return;
        }
        const emittedAt = yield* DateTime.now;
        const nativeItemId = `extension-error:${turn.itemPosition.nextOrdinal}`;
        const extensionName = piExtensionDisplayName(recordString(event, "extensionPath"));
        const extensionEvent = recordString(event, "event");
        const detail = recordString(event, "error")?.trim();
        const message = [
          `${extensionName} failed${extensionEvent === undefined ? "" : ` during ${extensionEvent}`}.`,
          detail === undefined || detail.length === 0 ? undefined : detail.slice(0, 2_000),
        ]
          .filter((part): part is string => part !== undefined)
          .join("\n\n");
        const failure = makeProviderFailure({
          message,
          class: "provider_error",
          retryable: false,
        });
        yield* emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            status: "failed",
            title: extensionName,
            completedAt: emittedAt,
            type: "error",
            failure,
          },
        });
      });

      // ── turn lifecycle ────────────────────────────────────

      /** One `get_entries` listing, or null when the request failed or named no leaf. */
      const listSessionEntries = (since: string | null, timeoutMs: number) =>
        request({ type: "get_entries", ...(since === null ? {} : { since }) }, timeoutMs).pipe(
          Effect.map(piSessionListing),
          Effect.orElseSucceed(() => null),
        );

      /**
       * Locate this turn's first user entry and the new leaf in pi's session
       * tree. The user-entry id becomes the provider turn's native ref (the
       * point `fork` rolls back to); the leaf becomes the conversation head.
       * `get_entries` is append-ordered and keeps abandoned branches, so both
       * come from walking the leaf's `parentId` chain, never from list order.
       * A leaf that no longer descends from the previous one means something
       * outside T3 rewound the session, such as an extension calling
       * `navigateTree`. The user entries left on the active branch are then
       * returned so orchestration can roll back runs that fell off it.
       * Pure bookkeeping: failures degrade to the synthetic refs.
       */
      const captureTurnTreeRefs = Effect.fnUntraced(function* (
        timeoutMs = PI_REQUEST_TIMEOUT_MS,
      ): Effect.fn.Return<PiTurnTreeRefs | null> {
        const cursorWasStale = leafCursorStale;
        const previousLeaf = lastKnownLeaf;
        const fullListing = cursorWasStale || previousLeaf === null;
        const listing = yield* listSessionEntries(fullListing ? null : previousLeaf, timeoutMs);
        const turnWalk =
          listing === null ? null : walkPiBranch(listing.entries, listing.leafId, previousLeaf);
        const rewound = turnWalk !== null && previousLeaf !== null && !turnWalk.reachedStop;
        // A `since` window ends at the previous leaf; the rewound branch
        // continues past it, so its ancestry needs the whole tree.
        const tree = rewound && !fullListing ? yield* listSessionEntries(null, timeoutMs) : listing;
        if (listing === null || turnWalk === null || tree === null) {
          // The read failed or its ancestry loops. Pi may have advanced past
          // `lastKnownLeaf` meanwhile, so the cursor can no longer be trusted
          // to bound a single turn.
          leafCursorStale = true;
          return null;
        }
        lastKnownLeaf = listing.leafId;
        leafCursorStale = false;
        const turnStartEntryId = turnWalk.userEntryIds.at(-1);
        // Only a branch walked to its root lists every survivor; a partial or
        // cyclic walk would roll back runs that are still in the conversation.
        // A replaced session has a different tree. Only an old leaf still in
        // this tree proves an in-session rewind rather than a session switch.
        const branch =
          rewound && previousLeaf !== null && tree.entries.has(previousLeaf)
            ? walkPiBranch(tree.entries, listing.leafId, null)
            : undefined;
        return {
          // Without a trustworthy cursor the walk spans more than one turn, so
          // its earliest user entry belongs to an earlier turn. Keep the
          // synthetic ref rather than pointing rollback too far back; the next
          // turn gets an accurate ref again. A turn that left nothing on the
          // active branch (a command, or a rewind) gets no ref: a rollback
          // past it needs no fork of its own.
          nativeTurnRef: cursorWasStale
            ? undefined
            : turnStartEntryId !== undefined
              ? providerRef(turnStartEntryId)
              : turnWalk.entryCount === 0
                ? null
                : undefined,
          leafId: listing.leafId,
          retainedNativeTurnIds: branch?.reachedStop === true ? branch.userEntryIds : undefined,
        };
      });

      const finalizeTurn = Effect.fnUntraced(function* (
        state: PiThreadState,
        processEnded = false,
      ) {
        customAnswerFollowUps.clear();
        const turn = state.activeTurn;
        if (turn === null) return;
        const interrupted = turn.interrupted || turn.nativeAborted;
        if (
          turn.replyCutShort &&
          !interrupted &&
          !turn.failure &&
          !turn.rejectedPromptFailure &&
          !processEnded
        )
          yield* emitExtensionOutput(`${flavor.label} reached the reply length limit.`);
        state.activeTurn = null;
        latestAsyncRuns = [];
        const completedAt = yield* DateTime.now;
        if (interrupted) {
          for (const [id, owner] of openTools) if (owner === turn) openTools.delete(id);
          for (const [id, owner] of asyncRuns) if (owner.turn === turn) asyncRuns.delete(id);
        }
        yield* completeOpenStreamItems(turn);
        if (turn.activeCompaction !== null) {
          const status = interrupted ? "cancelled" : turn.failure === null ? "completed" : "failed";
          yield* emitCompaction(turn, turn.activeCompaction, status);
          turn.activeCompaction = null;
        }
        if (turn.activeProviderRetry !== null) {
          if (interrupted) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "interrupted", completedAt);
            turn.activeProviderRetry = null;
          } else if (turn.failure === null) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", completedAt);
            turn.activeProviderRetry = null;
          }
        }
        // Stop clears Pi's unread queue. An ordinary settlement consumes it. A Pi that died
        // never read it, so it stays unread for the chat to queue again.
        for (const [messageId, steer] of turn.unreadSteers) {
          if (!steer.queued || (processEnded && !interrupted)) continue;
          yield* emitSteerStatus(turn, messageId, interrupted ? "cancelled" : "completed");
        }
        yield* cancelPendingPrompts(completedAt);
        const treeRefs =
          turn.stopTreeRefs !== undefined ? turn.stopTreeRefs : yield* captureTurnTreeRefs();
        const tokenUsage = !processEnded
          ? yield* readTokenUsage(turn.latestCompactionAfterTokens, completedAt)
          : undefined;
        const failure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
        const { samples, incomplete, hasSubagents, ...totals } = turn.usage;
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            ...(treeRefs === null || treeRefs.nativeTurnRef === undefined
              ? {}
              : { nativeTurnRef: treeRefs.nativeTurnRef }),
            ...(state.providerThread.nativeThreadRef === null
              ? {}
              : { nativeThreadRef: state.providerThread.nativeThreadRef }),
            status: interrupted ? "interrupted" : failure !== null ? "failed" : "completed",
            completedAt,
            ...piGenerationField(turn),
            ...(tokenUsage === undefined ? {} : { tokenUsage }),
            turnTokenUsage:
              samples === 0
                ? { usageScope: "main_agent", hasSubagents, usageStatus: "unavailable" }
                : {
                    usageScope: "main_agent",
                    hasSubagents,
                    usageStatus:
                      interrupted || failure !== null || incomplete ? "partial" : "complete",
                    ...totals,
                  },
          },
        });
        yield* updateProviderThread(
          state,
          {
            pendingBackgroundTasks: asyncRoster(state),
            status: "idle",
            ...(treeRefs === null
              ? {}
              : {
                  nativeConversationHeadRef:
                    treeRefs.leafId === null ? null : providerRef(treeRefs.leafId),
                }),
          },
          treeRefs?.retainedNativeTurnIds,
        );
        yield* updateProviderSession(
          failure !== null ? "error" : "ready",
          failure?.message ?? null,
        );
        if (failure !== null) {
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          if (turn.activeProviderRetry !== null) {
            yield* emitProviderRetry(
              turn,
              { ...turn.activeProviderRetry, failure },
              "failed",
              completedAt,
            );
          } else {
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...baseItemFields(turn, failureItemId, completedAt, completedAt),
                status: "failed",
                title: null,
                completedAt,
                type: "error",
                failure,
              },
            });
          }
          yield* emit({
            type: "turn.terminal",
            driver,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            ...(!closed &&
            ([...openTools.values()].includes(turn) ||
              [...asyncRuns.values()].some((run) => run.turn === turn))
              ? { childTurnsContinue: true }
              : {}),
            failureItemOrdinal: itemOrdinal(turn, failureItemId),
            status: "failed",
            failure,
            ...(turn.activeProviderRetry === null
              ? {}
              : {
                  retry: turn.activeProviderRetry.retry,
                  retryStartedAt: turn.activeProviderRetry.startedAt,
                }),
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status: interrupted ? "interrupted" : "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        }
        state.lastOutput = turn.itemPosition;
      });

      // ── event pump ────────────────────────────────────────

      // Extensions can move Pi to another session file (ctx.newSession); resume that one.
      const adoptLiveSessionFile = (state: PiThreadState, stateData: unknown) => {
        const sessionFile = recordString(stateData, "sessionFile");
        const previousFile = state.providerThread.nativeThreadRef?.nativeId;
        if (sessionFile === undefined || sessionFile === previousFile) return;
        state.lastOutput = null;
        if (previousFile != null) state.supersededSessionFiles.add(previousFile);
        state.supersededSessionFiles.delete(sessionFile);
        state.providerThread = {
          ...state.providerThread,
          nativeThreadRef: providerRef(sessionFile),
        };
        lastNativeThreadId = sessionFile;
      };

      const scheduleSettleProbe = (
        turn: ActivePiTurn,
        settleAfterAgentActivity = false,
        attempt = 1,
      ) => {
        const providerTurnId = turn.providerTurn.id;
        const settleProbeGeneration = turn.settleProbeGeneration;
        return request({ type: "get_state" }, 2_000).pipe(
          Effect.matchEffect({
            onSuccess: (data) =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                data,
              }),
            // A failed probe still has to reach the pump. Dropping it would
            // leave a command-only turn active forever, because Pi never emits
            // agent events for one.
            onFailure: () =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                probeFailed: true,
              }),
          }),
          Effect.ignore,
          Effect.forkIn(scope),
        );
      };

      // A steer outdates the settle probe before it. One that starts no run has to ask again.
      const probeAfterSteer = (turn: ActivePiTurn) =>
        Effect.suspend(() =>
          threadState?.activeTurn === turn &&
          (turn.settleWhenIdle || (turn.commandAcknowledged && !turn.sawAgentActivity))
            ? scheduleSettleProbe(turn, turn.settleWhenIdle)
            : Effect.void,
        );

      const stopPendingWake = Effect.fnUntraced(function* (wake: PiWake) {
        if (pendingWake !== wake || threadState !== wake.state || closed) return;
        pendingWake = null;
        stopRequested = true;
        yield* cancelPendingPrompts(yield* DateTime.now);
        yield* connection.terminate;
      });

      /** Keeps a run nobody asked for until the chat has a turn for it. */
      const openWake = Effect.fnUntraced(function* (
        state: PiThreadState | null,
        events: Array<PiRpcRecord>,
        /** The turn the session was opened for is about to claim the run. */
        opening = false,
      ) {
        const [first] = events;
        if (
          state?.providerThread.appThreadId == null ||
          continuationRequests === undefined ||
          closed ||
          stopRequested
        ) {
          unsolicitedActivityDetected = true;
          yield* updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
          yield* connection.terminate;
          return;
        }
        const wake: PiWake = {
          state,
          events,
          startedAt: (first && piEventArrivals.get(first)) ?? (yield* DateTime.now),
        };
        pendingWake = wake;
        if (rollbackBarrier !== null) {
          yield* stopPendingWake(wake);
          return;
        }
        yield* updateProviderSession("running", null);
        const askForTurn = continuationRequests
          .offer({
            threadId: state.providerThread.appThreadId,
            providerThreadId: state.providerThread.id,
            driver,
            detail: null,
            delivery: "adapter_buffered",
            dispatchIfCurrent: (dispatch) =>
              sessionEventPermit.withPermits(1)(
                Effect.suspend(() =>
                  pendingWake === wake && threadState === state && !closed
                    ? dispatch.pipe(
                        Effect.tap(() => releaseAsyncHolds()),
                        Effect.map(Option.some),
                        Effect.tapError(() => stopPendingWake(wake)),
                      )
                    : Effect.succeed(Option.none()),
                ),
              ),
            clearIfCurrent: () => sessionEventPermit.withPermits(1)(stopPendingWake(wake)),
          })
          .pipe(Effect.tapError(() => stopPendingWake(wake)));
        if (!opening) return yield* askForTurn;
        yield* Effect.sleep(OPENING_WAKE_GRACE).pipe(
          Effect.andThen(
            sessionEventPermit.withPermits(1)(
              Effect.suspend(() => (pendingWake === wake ? askForTurn : Effect.void)),
            ),
          ),
          Effect.forkIn(scope),
        );
      });

      const handleSessionEvent = Effect.fnUntraced(function* (event: PiRpcRecord) {
        if (event["type"] === "extension_ui_request" && event["method"] === "setStatus") {
          if (recordString(event, "statusKey") === PI_T3_COMPACTION_POINT_STATUS) {
            const point = Option.getOrUndefined(
              decodeSessionLine(recordString(event, "statusText") ?? ""),
            );
            if (recordField(point, "cleared") === true) preparedMayBeInstalled = false;
            const model = recordString(point, "model");
            const tokens = nonNegativeInteger(point, "tokens");
            compactionPoint =
              model === undefined || tokens === undefined || tokens === 0
                ? null
                : { model, tokens };
            return;
          }
        }
        // A buffered wake event is handled later; reply timing reads when it arrived.
        if (!piEventArrivals.has(event)) piEventArrivals.set(event, yield* DateTime.now);
        // An older run's widget continues to update during a buffered wake.
        if (
          event["type"] === "extension_ui_request" &&
          event["method"] === "setWidget" &&
          event["widgetKey"] === "subagent-async"
        ) {
          return yield* updateAsyncSubagents(event);
        }
        // Model-selection hooks can await a dialog before startTurn can claim
        // a wake. Keep interactive requests session-scoped until a turn owns
        // them; buffer native output and notifications for that turn.
        const interactiveUiRequest =
          event["type"] === "extension_ui_request" &&
          ["select", "confirm", "input", "editor"].includes(String(event["method"]));
        const openToolCallId =
          event["type"] === "tool_execution_update" || event["type"] === "tool_execution_end"
            ? recordString(event, "toolCallId")
            : undefined;
        if (openToolCallId !== undefined && closedTools.has(openToolCallId)) {
          if (event["type"] === "tool_execution_end") closedTools.delete(openToolCallId);
          return;
        }
        const openToolTurn =
          openToolCallId === undefined ? undefined : openTools.get(openToolCallId);
        const belongsToWake =
          openToolTurn === undefined &&
          !interactiveUiRequest &&
          !String(event["type"]).startsWith("t3.") &&
          event["type"] !== "response";
        if (failedOpeningEnd !== undefined) {
          if (event === failedOpeningEnd) failedOpeningEnd = undefined;
          else if (belongsToWake) return;
        }
        if (openingWake !== null && belongsToWake) {
          openingWake.push(event);
          return;
        }
        if (threadState?.activeTurn === null && pendingWake !== null && belongsToWake) {
          pendingWake.events.push(event);
          if (event["type"] === "agent_start") yield* updateProviderSession("running", null);
          if (event["type"] === "agent_settled") yield* updateProviderSession("ready", null);
          return;
        }
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        if (
          turn !== null &&
          meterPiEvent(turn.generation, event, piEventArrivals.get(event) ?? (yield* DateTime.now))
        ) {
          const generation = generationSnapshot(turn.generation.meter);
          if (generation !== undefined) {
            yield* emit({
              type: "provider_turn.updated",
              driver,
              threadId: turn.turnInput.threadId,
              providerTurn: { ...turn.providerTurn, generation },
            });
          }
        }
        switch (event["type"]) {
          case "agent_start": {
            if (turn === null) {
              if (state === null && (registrationInProgress || !registrationAttempted))
                openingWake = [event];
              else yield* openWake(state, [event]);
              return;
            }
            turn.sawAgentActivity = true;
            turn.nativeAborted = false;
            turn.settleWhenIdle = false;
            turn.settleProbeGeneration += 1;
            return;
          }
          case "message_start": {
            const role = recordString(event["message"], "role");
            if (turn !== null && role === "assistant") {
              turn.sawAgentActivity = true;
              yield* completeOpenStreamItems(turn);
              turn.streamItems.clear();
              turn.messageOrdinal += 1;
            }
            if (turn !== null && role === "user") {
              const text = contentText(recordField(event["message"], "content"));
              if (turn.unreadPrompt !== undefined && text.startsWith(turn.unreadPrompt)) {
                turn.unreadPrompt = undefined;
                return;
              }
              const first = turn.unreadSteers.entries().next().value;
              if (first !== undefined) {
                turn.unreadSteers.delete(first[0]);
                if (first[1].queued) yield* emitSteerStatus(turn, first[0], "completed", true);
              }
            }
            return;
          }
          case "entry_appended": {
            const entry = event["entry"];
            const kind = recordString(entry, "customType");
            if (kind === "step-subagent-response")
              yield* handleLaneAnswer(recordField(entry, "data"));
            if (stepCode && kind === "step-goal" && state !== null)
              yield* reportStepGoal(state, recordField(entry, "data"));
            return;
          }
          case "queue_update": {
            const waiting = event["steering"];
            if (turn === null || !Array.isArray(waiting)) return;
            for (const [messageId, steer] of turn.unreadSteers) {
              if (waiting.includes(steer.text)) yield* markSteerQueued(turn, messageId);
            }
            return;
          }
          case "message_update": {
            if (turn === null) return;
            turn.sawAgentActivity = true;
            // Pi sends auto_retry_end only after the message ends; streamed output is recovery.
            if (turn.activeProviderRetry !== null) {
              const recoveredAt = yield* DateTime.now;
              yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", recoveredAt);
              turn.activeProviderRetry = null;
            }
            yield* reportLiveUsage(turn, event["usage"]);
            const delta = event["assistantMessageEvent"];
            const deltaType = recordString(delta, "type");
            const contentIndex = recordNumber(delta, "contentIndex") ?? 0;
            if (deltaType === "text_start" || deltaType === "thinking_start") {
              // A provider that reconnects mid-block starts it again; its earlier text is abandoned.
              const restarted = turn.streamItems.get(
                streamItemId(
                  turn,
                  contentIndex,
                  deltaType === "text_start" ? "assistant_message" : "reasoning",
                ),
              );
              if (restarted !== undefined && !restarted.completed) {
                restarted.text = "";
                if (restarted.publishedText !== undefined) restarted.publishedText = "";
                restarted.sentParagraph = false;
              }
              return;
            }
            if (deltaType === "text_delta" || deltaType === "thinking_delta") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_delta" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              if (item.completed) return;
              const chunk = recordString(delta, "delta") ?? "";
              const firstParagraph =
                !item.sentParagraph &&
                (chunk.includes("\n\n") || (chunk.startsWith("\n") && item.text.endsWith("\n")));
              item.text += chunk;
              if (!item.publishedText || firstParagraph) {
                if (!item.text.trim()) return;
                item.sentParagraph = firstParagraph;
                yield* emitStreamItem(turn, item, "running");
              } else yield* scheduleStreamFlush(turn, item);
              return;
            }
            if (deltaType === "text_end" || deltaType === "thinking_end") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_end" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              yield* completeStreamItem(
                turn,
                item,
                recordString(delta, "content") ?? recordString(delta, "thinking"),
              );
              return;
            }
            return;
          }
          case "message_end": {
            const message = event["message"];
            const role = recordString(message, "role");
            if (role === "custom" && recordField(message, "display") === true) {
              if (stepCode && (yield* handleLaneEnd(message))) return;
              const text = contentText(recordField(message, "content"));
              return yield* emitExtensionOutput(stepCode ? stepNoticeText(text) : text);
            }
            if (turn === null || role !== "assistant") return;
            const sample = recordField(message, "usage");
            const input = nonNegativeInteger(sample, "input");
            const output = nonNegativeInteger(sample, "output");
            if (input === undefined || output === undefined) {
              turn.usage.incomplete = true;
            } else {
              // Pi excludes both cache counters from input, and includes reasoning in output.
              const read = nonNegativeInteger(sample, "cacheRead") ?? 0;
              const write = nonNegativeInteger(sample, "cacheWrite") ?? 0;
              turn.usage.samples++;
              turn.usage.inputTokens += input + read + write;
              turn.usage.outputTokens += output;
              turn.usage.cachedInputTokens += read;
              turn.usage.cacheCreationTokens += write;
              const reasoning = nonNegativeInteger(sample, "reasoning");
              if (reasoning !== undefined)
                turn.usage.reasoningTokens =
                  (turn.usage.reasoningTokens ?? 0) + Math.min(output, reasoning);
            }
            const stopReason = recordString(message, "stopReason");
            turn.replyCutShort = stopReason === "length";
            yield* finishAssistantMessage(
              turn,
              stopReason === "error" || stopReason === "aborted"
                ? undefined
                : recordField(message, "content"),
            );
            if (stopReason === "error") {
              turn.failure ??= makeProviderFailure({
                message:
                  recordString(message, "errorMessage") ??
                  `${flavor.label} reported a model error.`,
                class: "provider_error",
              });
            } else if (stopReason !== undefined && stopReason !== "aborted") {
              // Pi goes on with a queued message after an error, so an answer means it recovered.
              turn.failure = null;
            }
            // Some providers stream zero usage and report it only on the finished message, whose
            // totalTokens is the context Pi compares to its compaction point.
            if (yield* backgroundCompactionEnabled) {
              yield* reportLiveUsage(turn, recordField(message, "usage"));
            }
            return;
          }
          case "tool_execution_start":
            if (turn !== null) {
              turn.sawAgentActivity = true;
              yield* emitToolItem(turn, event, "start");
            }
            return;
          case "tool_execution_update":
          case "tool_execution_end": {
            const target = openToolTurn ?? turn;
            if (target !== null)
              yield* emitToolItem(
                target,
                event,
                event["type"] === "tool_execution_end" ? "end" : "update",
              );
            return;
          }
          case "compaction_start": {
            if (turn === null) return;
            turn.settleProbeGeneration += 1;
            if (turn.activeCompaction !== null) {
              yield* emitCompaction(turn, turn.activeCompaction, "cancelled");
            }
            const startedAt = yield* DateTime.now;
            const compaction = {
              nativeItemId: compactionNativeItemId(turn),
              startedAt,
            } satisfies PiCompactionState;
            turn.activeCompaction = compaction;
            yield* emitCompaction(turn, compaction, "running");
            return;
          }
          case "compaction_end": {
            if (turn === null) return;
            const observedAt = yield* DateTime.now;
            const compaction = turn.activeCompaction ?? {
              nativeItemId: compactionNativeItemId(turn),
              startedAt: observedAt,
            };
            turn.activeCompaction = null;
            turn.compactionCancelled = event["aborted"] === true;
            const result = event["result"];
            // Pi says the summary's retries are over, but only this event says how they ended.
            if (turn.activeProviderRetry !== null && turn.failure === null) {
              yield* emitProviderRetry(
                turn,
                turn.activeProviderRetry,
                result != null ? "completed" : event["aborted"] === true ? "cancelled" : "failed",
                observedAt,
              );
              turn.activeProviderRetry = null;
            }
            if (result === null || result === undefined) {
              if (event["aborted"] === true) {
                yield* emitCompaction(turn, compaction, "cancelled");
                if (turn.settleWhenIdle || !turn.sawAgentActivity) {
                  yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
                }
                return;
              }
              const errorMessage =
                recordString(event, "errorMessage") ?? "Pi context compaction failed.";
              yield* emitCompaction(turn, compaction, "failed", {
                summary: (
                  makeProviderFailure({ message: errorMessage, class: "provider_error" }).summary ??
                  errorMessage
                ).slice(0, 1_000),
              });
              if (turn.settleWhenIdle || !turn.sawAgentActivity) {
                yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
              }
              return;
            }
            // An overflow can surface as a model error (`message_end` with
            // stopReason error) before Pi compacts and retries the turn. Clear
            // that failure only when Pi confirms that compaction will retry;
            // a successful non-retrying compaction must not erase an exhausted
            // provider retry.
            if (event["willRetry"] === true) {
              yield* withdrawFailedReply(turn);
              turn.failure = null;
            }
            turn.latestCompactionAfterTokens =
              nonNegativeInteger(result, "estimatedTokensAfter") ?? null;
            const summary = recordString(result, "summary");
            const beforeTokenCount = nonNegativeInteger(result, "tokensBefore");
            const afterTokenCount = nonNegativeInteger(result, "estimatedTokensAfter");
            yield* emitCompaction(turn, compaction, "completed", {
              ...(summary === undefined ? {} : { summary }),
              ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
              ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
            });
            if (turn.settleWhenIdle || !turn.sawAgentActivity) {
              yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
            }
            return;
          }
          case "auto_retry_start":
          // The summary request of a compaction retries by itself, without an agent-level retry.
          case "summarization_retry_scheduled": {
            if (turn === null) return;
            if (event["type"] === "auto_retry_start") yield* withdrawFailedReply(turn);
            const emittedAt = yield* DateTime.now;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const reportedMaximum = Math.trunc(recordNumber(event, "maxAttempts") ?? attempt);
            // Step Code reports 0 for a retry it never gives up on.
            const maxAttempts = reportedMaximum <= 0 ? null : Math.max(attempt, reportedMaximum);
            const retryDelayMs = Math.max(0, Math.trunc(recordNumber(event, "delayMs") ?? 0));
            const failure = makeProviderFailure({
              message:
                recordString(event, "errorMessage") ?? `${flavor.label} provider request failed.`,
              class: "provider_error",
              retryable: true,
            });
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: { attempt, maxAttempts, retryDelayMs },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies PiProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            yield* emitProviderRetry(turn, providerRetry, "running", emittedAt);
            return;
          }
          case "auto_retry_end": {
            if (turn === null) return;
            const emittedAt = yield* DateTime.now;
            if (event["success"] === true) {
              // The retry recovered. Pi emits the erroring `message_end`
              // before retrying, so leaving that failure in place would make
              // `agent_settled` terminalize a successful turn as failed.
              if (turn.activeProviderRetry !== null) {
                const attempt = Math.max(
                  1,
                  Math.trunc(
                    recordNumber(event, "attempt") ?? turn.activeProviderRetry.retry.attempt,
                  ),
                );
                const recoveredRetry = {
                  ...turn.activeProviderRetry,
                  retry: { ...turn.activeProviderRetry.retry, attempt },
                };
                yield* emitProviderRetry(turn, recoveredRetry, "completed", emittedAt);
                turn.activeProviderRetry = null;
              }
              turn.failure = null;
              return;
            }
            const failure = makeProviderFailure({
              message: recordString(event, "finalError") ?? "Pi tried again, but that failed too.",
              class: "provider_error",
              retryable: false,
            });
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: {
                attempt,
                maxAttempts: current === null ? attempt : current.retry.maxAttempts,
                retryDelayMs: current?.retry.retryDelayMs ?? null,
              },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies PiProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            turn.failure = failure;
            yield* emitProviderRetry(turn, providerRetry, "failed", emittedAt);
            return;
          }
          case "extension_ui_request":
            yield* handleExtensionUiRequest(event);
            return;
          case "extension_error": {
            yield* emitExtensionError(event);
            return;
          }
          case "agent_settled": {
            if (turn?.interrupted === true) {
              if (state === null) return;
              const liveState = yield* request({ type: "get_state" }, 2_000).pipe(
                Effect.orElseSucceed(() => undefined),
              );
              adoptLiveSessionFile(state, liveState);
              yield* finalizeTurn(state);
              return;
            }
            if (turn !== null) {
              // Step Code's verdict on a run that gave no usable answer: a repeat guard stopped it,
              // or it ended with neither text nor a tool call. No message or stop reason says so.
              const verdict = recordField(event, "failure");
              const verdictMessage = recordString(verdict, "message");
              if (verdictMessage !== undefined && turn.failure === null) {
                turn.failure = makeProviderFailure({
                  message: verdictMessage,
                  code: recordString(verdict, "reason"),
                  class: "provider_error",
                });
              }
              turn.nativeAborted = event["aborted"] === true;
              turn.settleWhenIdle = true;
              turn.settleProbeGeneration += 1;
              // A wake can settle while the newly joined user prompt is still
              // expanding. Its acknowledgement opens the idle-probe barrier.
              if (
                turn.adoptedWake &&
                pendingPromptResponses.some(
                  (pending) =>
                    pending.providerTurnId === turn.providerTurn.id &&
                    pending.kind === "turn_start",
                )
              )
                return;
              yield* scheduleSettleProbe(turn, true);
            }
            return;
          }
          case "response": {
            // Correlated responses never reach the pump; an id-less response
            // is the deferred ack of a fire-and-forget prompt/steer/compact.
            const command = recordString(event, "command");
            if (command === "compact") {
              const pendingCompact = pendingCompactResponses.shift();
              const compactTurn =
                pendingCompact?.providerTurnId === turn?.providerTurn.id ? turn : null;
              if (compactTurn !== null) compactTurn.manualCompactInFlight = false;
              if (event["success"] === true) {
                if (
                  pendingCompact?.kind === "turn_start" &&
                  compactTurn !== null &&
                  compactTurn.promptMayBeCommandOnly &&
                  !compactTurn.sawAgentActivity
                ) {
                  yield* scheduleSettleProbe(compactTurn);
                }
                return;
              }
              if (event["success"] !== false) return;
              if (compactTurn === null) return;
              if (compactTurn.activeCompaction !== null) return;
              if (pendingCompact?.kind === "steer") {
                yield* Effect.logWarning("Pi rejected a compact steer.", {
                  errorLength: recordString(event, "error")?.length,
                });
                return;
              }
              if (!compactTurn.compactionCancelled) {
                compactTurn.failure = makeProviderFailure({
                  message: recordString(event, "error") ?? "Pi compact failed.",
                  class: "provider_error",
                });
                if (state !== null) yield* finalizeTurn(state);
                return;
              }
              if (!compactTurn.sawAgentActivity) {
                yield* scheduleSettleProbe(compactTurn);
              }
              return;
            }
            const pendingPrompt = command === "prompt" ? pendingPromptResponses.shift() : undefined;
            const responseTurn =
              pendingPrompt?.providerTurnId === turn?.providerTurn.id ? turn : null;
            if (event["success"] === true) {
              if (responseTurn !== null && pendingPrompt?.messageId !== undefined) {
                yield* queuedSteer(responseTurn, pendingPrompt.messageId, event["data"]);
                yield* probeAfterSteer(responseTurn);
              }
              // Deferred success ack. Command-only prompts (pure extension
              // slash commands) never start an agent run and never emit
              // `agent_settled`, so probe for idleness. The probe result is
              // re-queued behind any events Pi emitted before answering
              // get_state, which keeps the check stream-ordered.
              if (
                pendingPrompt?.kind === "turn_start" &&
                responseTurn !== null &&
                (((responseTurn.promptMayBeCommandOnly ||
                  // An extension's `input` hook can answer any prompt itself.
                  recordString(event["data"], "disposition") === "handled") &&
                  !responseTurn.sawAgentActivity) ||
                  (responseTurn.adoptedWake &&
                    (responseTurn.settleWhenIdle || responseTurn.promptMayBeCommandOnly)))
              ) {
                responseTurn.commandAcknowledged = true;
                yield* scheduleSettleProbe(responseTurn, responseTurn.adoptedWake);
              }
              return;
            }
            if (event["success"] !== false) return;
            if (command === "steer" || pendingPrompt?.kind === "steer") {
              // A rejected steer only means that one message was refused. The
              // turn it was aimed at is still running on Pi, so terminalizing
              // here would report a failure while output keeps streaming.
              // Left unread, the chat sends the message again after this turn.
              if (responseTurn !== null && pendingPrompt?.messageId !== undefined) {
                yield* markSteerQueued(responseTurn, pendingPrompt.messageId);
                responseTurn.unreadSteers.delete(pendingPrompt.messageId);
                yield* probeAfterSteer(responseTurn);
              }
              yield* Effect.logWarning("Pi rejected a steer message.", {
                errorLength: recordString(event, "error")?.length,
              });
              return;
            }
            const failedTurn =
              command === "prompt" && pendingPrompt?.kind === "turn_start"
                ? responseTurn
                : command === "parse"
                  ? turn
                  : null;
            if (failedTurn !== null) {
              const failure = makeProviderFailure({
                message: recordString(event, "error") ?? "Pi rejected the prompt.",
                class: "provider_error",
              });
              if (failedTurn.adoptedWake && command === "prompt") {
                failedTurn.rejectedPromptFailure = failure;
                failedTurn.settleWhenIdle = true;
                yield* scheduleSettleProbe(failedTurn, true);
              } else {
                failedTurn.failure = failure;
                if (state !== null) yield* finalizeTurn(state);
              }
            }
            return;
          }
          case "t3.ui_request_expired": {
            const requestId = recordString(event, "requestId");
            if (requestId === undefined) return;
            const pending = pendingPrompts.get(requestId);
            if (pending === undefined || pending !== event["pending"]) return;
            pendingPrompts.delete(requestId);
            yield* cancelPrompt(pending, yield* DateTime.now);
            return;
          }
          case "t3.flush_extension_errors": {
            // Startup extension failures are informational and do not block
            // Pi, so attach them to the next real turn instead of creating a
            // standalone failed run.
            for (const extensionError of outOfTurnExtensionErrors.splice(0)) {
              yield* emitExtensionError(extensionError);
            }
            return;
          }
          case "t3.rollback_barrier": {
            if (rollbackBarrier !== null && event["barrier"] === rollbackBarrier)
              yield* Deferred.succeed(rollbackBarrier, undefined);
            return;
          }
          case "t3.settle_probe": {
            // New work increments the generation before the pump can consume
            // a stale idle snapshot, so only a current snapshot may settle.
            const data = event["data"];
            const probeFailed = event["probeFailed"] === true;
            const settleAfterAgentActivity = event["settleAfterAgentActivity"] === true;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            if (
              turn === null ||
              turn.providerTurn.id !== event["providerTurnId"] ||
              turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
              (!settleAfterAgentActivity && turn.sawAgentActivity) ||
              turn.activeCompaction !== null
            ) {
              return;
            }
            if (probeFailed) {
              if (!settleAfterAgentActivity) {
                if (state !== null) yield* finalizeTurn(state);
                return;
              }
              if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
                yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
                  Effect.andThen(scheduleSettleProbe(turn, true, attempt + 1)),
                  Effect.forkIn(scope),
                );
                return;
              }
              stopRequested = true;
              yield* connection.terminate;
              return;
            }
            if (
              recordField(data, "isStreaming") !== true &&
              recordField(data, "isCompacting") !== true
            ) {
              if ((recordNumber(data, "pendingMessageCount") ?? 0) > 0) {
                if (!settleAfterAgentActivity) return;
                if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
                  yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
                    Effect.andThen(scheduleSettleProbe(turn, true, attempt + 1)),
                    Effect.forkIn(scope),
                  );
                  return;
                }
                // An extension's `ctx.abort()` stops the run and keeps the queue, which Pi would
                // read at the next prompt. Left unread, the chat sends those messages again.
                yield* request({ type: "clear_queue" }, 2_000).pipe(Effect.ignore);
                for (const messageId of turn.unreadSteers.keys())
                  yield* markSteerQueued(turn, messageId);
                turn.unreadSteers.clear();
              }
              // Pi has confirmed it is idle after settling. A foreground tool whose
              // end was lost must not pin the process and block the network retry. Nested
              // calls and async workflows can still report results after settlement.
              if (settleAfterAgentActivity && turn.failure?.class === "transport_error") {
                for (const [id, owner] of openTools) {
                  if (owner !== turn) continue;
                  const item = turn.toolItems.get(id);
                  const openItem = item?.openItem;
                  if (!item || !openItem || item.parent !== undefined) continue;
                  openTools.delete(id);
                  delete item.openItem;
                  closedTools.add(id);
                  if (closedTools.size > 64) closedTools.delete(closedTools.values().next().value!);
                  const now = yield* DateTime.now;
                  yield* emitItemNode(
                    turn,
                    item.id,
                    "tool_call",
                    "interrupted",
                    openItem.startedAt ?? now,
                    now,
                    undefined,
                    id,
                  );
                  yield* emit({
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      ...openItem,
                      status: "interrupted",
                      completedAt: now,
                      updatedAt: now,
                    },
                  });
                }
              }
              turn.settleWhenIdle = false;
              if (state === null) return;
              adoptLiveSessionFile(state, data);
              yield* finalizeTurn(state);
            }
            return;
          }
          default:
            return;
        }
      });

      yield* Effect.gen(function* () {
        while (true) {
          const activeConnection = connection;
          const event = yield* Queue.take(activeConnection.events).pipe(
            Effect.catchTags({
              // Untraced: this runs inside the per-event pump loop.
              PiRpcError: Effect.fnUntraced(function* (error: PiRpcError) {
                // Let activation replace the failed startup before publishing its transport error.
                if (initialActivationPending) yield* Deferred.await(initialActivationDone);
                if (registrationLifecycle !== null) yield* Deferred.await(registrationLifecycle);
                if (activeConnection !== connection) return undefined;
                return yield* error;
              }),
            }),
          );
          if (event === undefined || activeConnection !== connection) continue;
          // Count live events once. A buffered wake can replay them later.
          if (event["type"] === "compaction_start") {
            nativeCompacting = true;
            nativeCompactions++;
          }
          if (event["type"] === "compaction_end") {
            nativeCompacting = false;
            if (preparedMayBeInstalled)
              yield* handPreparedCompaction(undefined).pipe(Effect.ignore, Effect.forkIn(scope));
          }
          yield* sessionEventPermit.withPermits(1)(
            Effect.suspend(() =>
              activeConnection === connection ? handleSessionEvent(event) : Effect.void,
            ),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              // Transport death finalizes any live turn. Stop-with-restart
              // closes the provider stream cleanly; only an unexpected death
              // is surfaced as an event-stream failure.
              const state = threadState;
              // Pi ending while nothing is in flight is an idle exit, not a failure.
              const idle =
                state !== null &&
                state.activeTurn === null &&
                pendingWake === null &&
                pendingPrompts.size === 0 &&
                asyncRuns.size === 0 &&
                openTools.size === 0 &&
                rollbackBarrier === null;
              asyncRuns.clear();
              openTools.clear();
              closedTools.clear();
              if (rollbackBarrier !== null)
                yield* Deferred.fail(
                  rollbackBarrier,
                  protocolError("Pi transport closed during rollback"),
                );
              pendingWake = null;
              const interrupted = state?.activeTurn?.interrupted === true;
              const ended = describePiEnd(flavor.label, Cause.squash(cause));
              if (state?.activeTurn != null) {
                state.activeTurn.failure = interrupted
                  ? null
                  : makeProviderFailure({
                      cause,
                      message: ended,
                      class: "transport_error",
                    });
                yield* finalizeTurn(state, true);
              } else {
                yield* cancelPendingPrompts(yield* DateTime.now);
              }
              if (unsolicitedActivityDetected) {
                yield* updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
                yield* Queue.end(events);
              } else if (stopRequested || idle) {
                yield* updateProviderSession("stopped", null);
                yield* Queue.end(events);
              } else {
                yield* updateProviderSession(
                  "error",
                  interrupted ? `${flavor.label} process was stopped.` : ended,
                );
                yield* Queue.fail(
                  events,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
                );
              }
            }),
          ),
        ),
        Effect.forkIn(scope),
      );

      // ── session runtime ───────────────────────────────────

      // Read the branch from the process about to fork, never from a different live thread.
      const piForkEntry = <E>(
        boundary: Exclude<PiForkBoundary, { type: "nothing" }>,
        createdAt: DateTime.Utc,
        readEntries: Effect.Effect<unknown, E>,
      ) => {
        if (boundary.type === "entry") return Effect.succeed(boundary.entryId);
        return readEntries.pipe(
          Effect.flatMap((data) => {
            const listing = piSessionListing(data);
            const id = listing && piUncapturedForkEntry(listing, boundary, createdAt);
            return id == null
              ? protocolError(`Pi turn ${boundary.turn.ordinal} has no captured session-tree entry`)
              : Effect.succeed(id);
          }),
        );
      };

      // CLI --fork uses Pi's own session format and sets the destination
      // cwd. RPC switch_session/clone alone would retain the source cwd.
      // This short-lived process never prompts or runs user extensions.
      const forkSessionIntoCwd = Effect.fnUntraced(function* (
        sourceFile: string,
        forkPoint: { readonly boundary: PiForkBoundary; readonly createdAt: DateTime.Utc } | null,
        threadId: ProviderAdapter.ProviderAdapterV2EnsureThreadInput["threadId"],
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const forkLaunch = buildPiRpcLaunch({
              flavor,
              launchArgs: resolvedLaunchArgs.args,
              environment: yield* prepareChatEnvironment({
                instanceId: options.instanceId,
                driver,
                threadId,
                environment: options.environment,
              }),
              mcpSession: undefined,
              extensionPath: undefined,
              disableExtensions: true,
              disableTools: true,
            });
            const forkConnection = yield* makePiRpcConnection({
              command: options.settings.binaryPath || flavor.command,
              args: [...forkLaunch.args, "--fork", sourceFile],
              cwd,
              env: forkLaunch.env,
            });
            yield* Stream.fromQueue(forkConnection.events).pipe(
              Stream.runDrain,
              Effect.ignore,
              Effect.forkScoped,
            );
            if (forkPoint && forkPoint.boundary.type !== "nothing") {
              const beforeEntry = yield* piForkEntry(
                forkPoint.boundary,
                forkPoint.createdAt,
                forkConnection.request({ type: "get_entries" }),
              );
              const result = yield* forkConnection.request({
                type: "fork",
                entryId: beforeEntry,
              });
              if (recordField(result, "cancelled") === true) {
                return yield* protocolError("A Pi extension cancelled the session fork");
              }
            }
            const state = yield* forkConnection.request({ type: "get_state" });
            const file = recordString(state, "sessionFile");
            if (file === undefined || file === sourceFile) {
              return yield* protocolError("Pi fork did not create a distinct session file");
            }
            return file;
          }),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      });

      // One at a time, so a hand-off and a clear reach the extension in the order decided here.
      // A hand-off passes `compactionsAtCopy`; a native compaction since then makes the copy stale.
      const handPreparedCompaction = (payload: unknown, compactionsAtCopy?: number) =>
        preparedHandOffPermit.withPermit(
          Effect.gen(function* () {
            if (payload !== undefined) {
              if (nativeCompacting || compactionsAtCopy !== nativeCompactions) {
                return yield* protocolError("Pi compacted by itself since the copy was taken");
              }
              preparedMayBeInstalled = true;
            }
            const encoded =
              payload === undefined
                ? ""
                : Buffer.from(yield* encodePiJson(payload)).toString("base64");
            // Extension commands run at once, even while a turn streams.
            const result = yield* request({
              type: "prompt",
              message: `/${PI_T3_PREPARED_COMPACTION_COMMAND} ${encoded}`.trimEnd(),
            });
            const disposition = recordString(result, "disposition");
            if (disposition !== undefined && disposition !== "handled") {
              return yield* protocolError(
                "SSHCode's Pi extension did not take the prepared compaction",
              );
            }
            if (payload === undefined) preparedMayBeInstalled = false;
          }),
        );

      const clearPreparedCompaction = Effect.suspend(() =>
        closed || nativeCompacting || !preparedMayBeInstalled
          ? Effect.void
          : handPreparedCompaction(undefined).pipe(Effect.ignore),
      );

      // Pi's own compaction on a copy of the session, handed to T3's extension in the live Pi,
      // which uses it the next time Pi compacts. The live session keeps working meanwhile.
      const prepareCompaction = Effect.fn("PiAdapter.prepareCompaction")(
        function* (prepareInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly modelSelection: ModelSelection;
        }) {
          const sessionFile = prepareInput.providerThread.nativeThreadRef?.nativeId;
          const state = threadState;
          if (!(yield* backgroundCompactionEnabled)) {
            return yield* protocolError("Background compaction is off");
          }
          if (
            closed ||
            sessionFile == null ||
            state?.providerThread.id !== prepareInput.providerThread.id ||
            state.providerThread.nativeThreadRef?.nativeId !== sessionFile
          ) {
            return yield* protocolError(
              "Pi is not running this session, so it cannot compact a copy of it",
            );
          }
          const live = yield* request({ type: "get_state" });
          const liveModel = recordField(live, "model");
          const provider = recordString(liveModel, "provider");
          const modelId = recordString(liveModel, "id");
          const thinkingLevel = recordString(live, "thinkingLevel");
          if (recordString(live, "sessionFile") !== sessionFile) {
            return yield* protocolError("Pi moved to another session file");
          }
          if (provider === undefined || modelId === undefined) {
            return yield* protocolError("Pi has no model to compact with");
          }
          const modelKey = `${provider}/${modelId}`;
          if (copyUnsupportedModels.has(modelKey)) {
            return yield* protocolError(`Pi cannot load ${modelKey} without extensions`);
          }
          let handed = false;
          const compactionsAtCopy = nativeCompactions;
          const helper = Effect.gen(function* () {
            const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-compaction-" });
            // Complete lines only: Pi repairs a torn last line by appending to the file it reads.
            const bytes = yield* fileSystem.readFile(sessionFile);
            const end = bytes.lastIndexOf(10);
            const lastLine = new TextDecoder().decode(
              bytes.subarray(bytes.lastIndexOf(10, end - 1) + 1, Math.max(end, 0)),
            );
            const leafId = readPiSessionEntry(
              Option.getOrUndefined(decodeSessionLine(lastLine)),
            )?.[0];
            if (end === -1 || leafId === undefined) {
              return null;
            }
            const hook = path.join(dir, "compaction.ts");
            yield* fileSystem.writeFileString(hook, PI_T3_COMPACTION_EXTENSION_SOURCE);
            const snapshot = path.join(dir, "snapshot.jsonl");
            yield* fileSystem.writeFile(snapshot, bytes.subarray(0, end + 1));
            const launch = buildPiRpcLaunch({
              launchArgs: resolvedLaunchArgs.args,
              environment: options.environment,
              mcpSession: undefined,
              extensionPath: undefined,
              disableExtensions: true,
              disableTools: true,
            });
            const copy = yield* makePiRpcConnection({
              command: options.settings.binaryPath || "pi",
              args: [...launch.args, "--extension", hook, "--session-dir", dir, "--fork", snapshot],
              cwd,
              env: launch.env,
            });
            yield* Stream.fromQueue(copy.events).pipe(
              Stream.runDrain,
              Effect.ignore,
              Effect.forkScoped,
            );
            yield* copy
              .request({ type: "set_model", provider, modelId })
              .pipe(
                Effect.tapError((error) =>
                  error._tag === "PiRpcError" && error.operation === "set_model"
                    ? Effect.sync(() => copyUnsupportedModels.add(modelKey))
                    : Effect.void,
                ),
              );
            if (thinkingLevel !== undefined) {
              yield* copy.request({ type: "set_thinking_level", level: thinkingLevel });
            }
            // No focus of our own: the summary stands in for the one Pi makes at its compaction
            // point, so it uses Pi's own prompt and keeps as much as that one would.
            const result = yield* copy
              .request({ type: "compact" }, PI_BACKGROUND_COMPACTION_TIMEOUT_MS)
              .pipe(
                Effect.catchIf(
                  (error) =>
                    error._tag === "PiRpcError" &&
                    error.operation === "compact" &&
                    (error.detail === "Nothing to compact (session too small)" ||
                      error.detail === "Already compacted" ||
                      error.detail === "Compaction cancelled"),
                  () => Effect.succeed(null),
                ),
              );
            if (result === null) return null;
            const summary = recordString(result, "summary");
            const firstKeptEntryId = recordString(result, "firstKeptEntryId");
            const tokensBefore = nonNegativeInteger(result, "tokensBefore");
            const estimatedTokensAfter = nonNegativeInteger(result, "estimatedTokensAfter");
            if (
              summary === undefined ||
              firstKeptEntryId === undefined ||
              tokensBefore === undefined ||
              estimatedTokensAfter === undefined
            ) {
              return yield* protocolError("Pi did not compact the copy", result);
            }
            if (!(yield* backgroundCompactionEnabled)) {
              return yield* protocolError("Background compaction turned off");
            }
            // The copy took minutes; a summary for another file or model must not reach Pi.
            const now = yield* request({ type: "get_state" });
            const nowModel = recordField(now, "model");
            if (
              recordString(now, "sessionFile") !== sessionFile ||
              `${recordString(nowModel, "provider")}/${recordString(nowModel, "id")}` !== modelKey
            ) {
              return yield* protocolError("Pi changed session or model while the copy compacted");
            }
            handed = true;
            yield* handPreparedCompaction(
              {
                sessionFile,
                model: modelKey,
                leafId,
                summary,
                firstKeptEntryId,
                tokensBefore,
                estimatedTokensAfter,
                usage: recordField(result, "usage"),
                details: recordField(result, "details"),
              },
              compactionsAtCopy,
            );
            return {
              nativeThreadId: sessionFile,
              sourceNativeThreadId: sessionFile,
              cutPoint: leafId,
              afterTokenCount: estimatedTokensAfter,
              isInstalled: () => preparedMayBeInstalled,
            } satisfies ProviderAdapter.ProviderAdapterV2PreparedCompaction;
          }).pipe(
            Effect.scoped,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          // In the live session's scope, so closing the session also stops the copy's Pi.
          const fiber = yield* helper.pipe(Effect.forkIn(scope));
          return yield* Fiber.join(fiber).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber)),
            // A summary the live Pi may hold must not outlive a prepare that did not return it.
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) || !handed ? Effect.void : clearPreparedCompaction,
            ),
          );
        },
        (effect) =>
          effect.pipe(
            Effect.mapError((cause) =>
              Predicate.isTagged(cause, "ProviderAdapterProtocolError")
                ? cause
                : new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: PI_PROVIDER,
                    detail: "Pi could not compact a copy of the session",
                    cause,
                  }),
            ),
          ),
      );

      const discardPreparedCompaction = Effect.fn("PiAdapter.discardPreparedCompaction")(
        // Clears whatever the live Pi holds, even after a switch, so it cannot surface on a switch back.
        function* (_prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction) {
          yield* clearPreparedCompaction;
        },
        (effect) => Effect.ignore(effect),
      );

      const readSessionFile = Effect.fnUntraced(function* (file: string) {
        const info = yield* fileSystem.stat(file).pipe(Effect.orElseSucceed(() => null));
        if (info?.type !== "File") return null;
        const entries = new Map<string, PiSessionEntry>();
        let leafId: string | null = null;
        const readable = yield* fileSystem.stream(file).pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.sync(() => {
              const entry = readPiSessionEntry(Option.getOrUndefined(decodeSessionLine(line)));
              if (entry === null) return;
              const [id, value] = entry;
              entries.set(id, value);
              leafId = id;
            }),
          ),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        return readable ? { entries, leafId } : null;
      });

      const historicalSessionFiles = Effect.fnUntraced(function* (sessionFile: string) {
        const dir = path.dirname(sessionFile);
        const dirPath = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
        const siblings = yield* fileSystem
          .readDirectory(dirPath)
          .pipe(Effect.orElseSucceed(() => []));
        return siblings
          .filter((name) => name.endsWith(".jsonl") && name !== path.basename(sessionFile))
          .sort((a, b) => b.localeCompare(a))
          .map((name) => path.join(dirPath, name));
      });

      const readHistoricalSession = Effect.fnUntraced(function* (file: string) {
        // A sibling symlink must never redirect a checkpoint search.
        const realFile = yield* fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => null));
        return realFile === file ? yield* readSessionFile(file) : null;
      });

      // Old records hold entry IDs without a session file. Recover only when both
      // timestamped user entries are on the same branch in a sibling session.
      const findHistoricalForkSession = Effect.fnUntraced(function* (
        currentFile: string,
        target: OrchestrationV2ProviderTurn,
        boundary: OrchestrationV2ProviderTurn,
        entryId: string,
      ) {
        const targetId = piTurnEntryId(target);
        const startedAt = target.startedAt;
        const completedAt = target.completedAt;
        const boundaryEnd = boundary.completedAt;
        if (
          targetId === undefined ||
          startedAt == null ||
          completedAt == null ||
          boundaryEnd === null
        ) {
          return undefined;
        }
        const from = DateTime.toEpochMillis(startedAt);
        const between = DateTime.toEpochMillis(completedAt);
        const to = DateTime.toEpochMillis(boundaryEnd);
        for (const file of yield* historicalSessionFiles(currentFile)) {
          const listing = yield* readHistoricalSession(file);
          if (!listing) continue;
          const { entries, leafId } = listing;
          if (
            piUserEntryInWindow(entries.get(targetId), from, between) &&
            piUserEntryInWindow(entries.get(entryId), between, to) &&
            walkPiBranch(entries, leafId, entryId)?.reachedStop === true &&
            walkPiBranch(entries, entryId, targetId)?.reachedStop === true
          ) {
            return file;
          }
        }
        return undefined;
      });

      const findHistoricalCheckpointSession = Effect.fnUntraced(function* (
        boundaryFile: string,
        targetId: string,
        earliestPromptAt: DateTime.Utc,
        completedAt: DateTime.Utc,
      ) {
        const from = DateTime.toEpochMillis(earliestPromptAt);
        const to = DateTime.toEpochMillis(completedAt);
        let match: PiHistoricalCheckpoint | undefined;
        for (const file of yield* historicalSessionFiles(boundaryFile)) {
          const listing = yield* readHistoricalSession(file);
          if (listing === null || !piUserEntryInWindow(listing.entries.get(targetId), from, to))
            continue;
          const retained = piRetainedCheckpoint(listing, targetId, to);
          if (retained === undefined) continue;
          if (
            match !== undefined &&
            !piSameHistory(listing, retained.headId, match.listing, match.retained.headId)
          ) {
            return yield* protocolError(
              "Pi rollback found conflicting histories for the checkpoint",
            );
          }
          if (
            match === undefined ||
            (match.retained.forkEntryId !== undefined && retained.forkEntryId === undefined)
          ) {
            match = { file, listing, retained };
          }
        }
        return match;
      });

      // A workspace handoff restarts Pi in a new cwd, but the session header still names the old one.
      const sessionFileInCwd = Effect.fnUntraced(function* (
        sessionFile: string,
        threadId: ProviderAdapter.ProviderAdapterV2EnsureThreadInput["threadId"],
      ) {
        if (yield* sessionHeaderNamesCwd(sessionFile)) return sessionFile;
        return yield* forkSessionIntoCwd(sessionFile, null, threadId);
      });

      const discoverModels = Effect.fnUntraced(function* () {
        const modelsData = yield* request({ type: "get_available_models" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const models = recordField(modelsData, "models");
        if (Array.isArray(models)) {
          listedModels.clear();
          for (const model of models) {
            rememberModelContextWindow(model);
            listedModels.set(
              `${recordString(model, "provider")}/${recordString(model, "id")}`,
              model,
            );
          }
          modelsDiscovered = true;
        }
      });

      const registerThreadState = Effect.fnUntraced(function* (
        threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
        publish = true,
      ) {
        if (rollbackBarrier !== null)
          return yield* protocolError("Cannot register a Pi thread during rollback");
        if (threadState !== null && threadState.activeTurn !== null) {
          return yield* protocolError("Cannot register a Pi thread while a turn is active");
        }
        if (pendingWake !== null) {
          const state = threadState;
          if (
            state !== null &&
            state === pendingWake.state &&
            state.providerThread.appThreadId === threadInput.threadId &&
            (threadInput.existingProviderThread === undefined ||
              threadInput.existingProviderThread.nativeThreadRef?.nativeId ===
                state.providerThread.nativeThreadRef?.nativeId)
          )
            return state.providerThread;
          return yield* protocolError(
            "Cannot switch Pi threads while native work is awaiting a turn",
          );
        }
        const existing = threadInput.existingProviderThread;
        const resumeId = existing?.nativeThreadRef?.nativeId;
        const needsNewSession = resumeId == null && registrationAttempted;
        registrationAttempted = true;
        // Re-attaching the live file reloads every extension and loses its in-flight work.
        // The first get_state also waits for startup hooks, just like a session switch. Step Code
        // downloads its page tool there the first time.
        let stateData =
          !needsNewSession || initialActivationPending
            ? yield* request({ type: "get_state" }, PI_SESSION_TIMEOUT_MS)
            : undefined;
        const attached = recordString(stateData, "sessionFile");
        const alreadyAttached =
          resumeId != null &&
          attached !== undefined &&
          path.resolve(cwd, attached) === path.resolve(cwd, resumeId);
        if (!alreadyAttached && (resumeId != null || needsNewSession)) {
          if (pendingWake !== null)
            return yield* protocolError(
              "Cannot switch Pi threads while native work is awaiting a turn",
            );
          lastNativeThreadId = resumeId ?? lastNativeThreadId;
          // Even a failed lifecycle operation can change Pi's native session.
          // Never leave the old app binding or model defaults usable afterward.
          threadState = null;
          openingWake = null;
          appliedModel = null;
          appliedThinking = null;
          appliedSessionName = null;
          baselineModel = null;
          baselineThinking = null;
          contextWindow = null;
          compactionPoint = null;
          nativeCompacting = false;
          preparedMayBeInstalled = false;
          compactionPointReporting = false;
          nativeCompactions++;
          const result = yield* registerSession(
            resumeId != null
              ? {
                  type: "switch_session",
                  sessionPath: yield* sessionFileInCwd(resumeId, threadInput.threadId),
                }
              : { type: "new_session" },
          );
          if (recordField(result, "cancelled") === true) {
            return yield* protocolError("A Pi extension cancelled the session switch");
          }
          stateData = undefined;
        }
        stateData ??= yield* request({ type: "get_state" });
        if (!modelsDiscovered) yield* discoverModels();
        thinkingModel = recordField(stateData, "model");
        contextWindow = rememberModelContextWindow(thinkingModel);
        // Each baseline is captured independently, and only while nothing has
        // been applied yet, so a `get_state` that arrives after our own
        // selection cannot record that selection as Pi's default.
        if (baselineModel === null && appliedModel === null) {
          const stateModel = recordField(stateData, "model");
          const provider = recordString(stateModel, "provider");
          const modelId = recordString(stateModel, "id");
          if (provider !== undefined && modelId !== undefined) {
            baselineModel = { provider, modelId };
          }
        }
        if (baselineThinking === null && appliedThinking === null) {
          baselineThinking = recordString(stateData, "thinkingLevel") ?? null;
        }
        // switch_session accepts a file path, not Pi's display session UUID.
        const nativeId = recordString(stateData, "sessionFile");
        if (nativeId === undefined) {
          return yield* protocolError("get_state returned no persisted sessionFile", stateData);
        }
        if (needsNewSession && nativeId === lastNativeThreadId) {
          return yield* protocolError("Pi did not create a distinct session file");
        }
        lastNativeThreadId = nativeId;
        const createdAt = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing !== undefined
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(nativeId),
                ...(needsNewSession ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver,
                  nativeThreadId: nativeId,
                }),
                driver,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: providerRef(nativeId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt,
                updatedAt: createdAt,
              };
        if (
          alreadyAttached &&
          threadState !== null &&
          threadState.providerThread.id === providerThread.id &&
          threadState.providerThread.appThreadId === threadInput.threadId
        ) {
          // A native wake during the state read still owns this binding.
          threadState.providerThread = providerThread;
        } else {
          if (pendingWake !== null)
            return yield* protocolError(
              "Cannot switch Pi threads while native work is awaiting a turn",
            );
          latestAsyncRuns = [];
          const opened: PiThreadState = {
            providerThread,
            activeTurn: null,
            lastOutput: null,
            supersededSessionFiles: new Set(),
          };
          yield* sessionEventPermit.withPermits(1)(
            Effect.suspend(() => {
              threadState = opened;
              const begun = openingWake;
              openingWake = null;
              return begun === null ? Effect.void : openWake(opened, begun, true);
            }),
          );
        }
        // Baseline the session-tree leaf so the first turn's user entry can
        // be located with a `since` cursor instead of a full entry scan.
        const baselineEntries = yield* request({ type: "get_entries" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        lastKnownLeaf = recordString(baselineEntries, "leafId") ?? null;
        // A successful full baseline makes the cursor trustworthy again. Only
        // a failed one leaves it stale, so a recovered session does not keep
        // skipping turn refs. An empty tree is a success with no leafId.
        leafCursorStale = baselineEntries === undefined;
        if (publish)
          yield* emit({
            type: "provider_thread.updated",
            driver,
            providerThread,
          });
        return providerThread;
      });

      const registerThread = (
        threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
        publish = true,
      ) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => {
            if (registrationInProgress)
              return protocolError("Cannot register a Pi thread during registration");
            registrationInProgress = true;
            return Effect.void;
          }),
          () => registerThreadState(threadInput, publish),
          (_, exit) =>
            Effect.sync(() => {
              registrationInProgress = false;
              if (Exit.isFailure(exit) && threadState === null) {
                openingWake = null;
                // Replies bypass the event pump. Even an agent_start still in its queue
                // belongs to the failed registration, never to an immediate retry.
                failedOpeningEnd = { type: "t3.failed_opening_end" };
                Queue.offerUnsafe(connection.events, failedOpeningEnd);
              }
            }),
        );

      const applySelection = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
        // pi.setModel and /preset can change the model without an RPC event.
        // Confirm cached selections against Pi before skipping them.
        const modelCached =
          modelSelection.model !== PI_INHERIT_MODEL_SLUG && modelSelection.model === appliedModel;
        let modelDrifted = false;
        if (modelCached || (thinking !== undefined && thinking === appliedThinking)) {
          const state = yield* request({ type: "get_state" });
          const stateModel = recordField(state, "model");
          thinkingModel = stateModel;
          const piModel = `${recordString(stateModel, "provider")}/${recordString(stateModel, "id")}`;
          modelDrifted = modelCached && piModel !== appliedModel;
          appliedThinking = recordString(state, "thinkingLevel") ?? null;
        }
        if (modelSelection.model === PI_INHERIT_MODEL_SLUG) {
          // Returning to "Pi default" after an explicit pick has to replay the
          // captured baseline, otherwise Pi stays on the last model applied.
          const restore = baselineModel;
          const restoringModel = appliedModel !== null && restore !== null;
          if (restoringModel) {
            // Extension model_select hooks can take as long as session setup.
            const restoredModel = yield* request(
              { type: "set_model", ...restore },
              PI_SESSION_TIMEOUT_MS,
            );
            thinkingModel =
              restoredModel ?? listedModels.get(`${restore.provider}/${restore.modelId}`);
            contextWindow = rememberModelContextWindow(restoredModel);
            appliedModel = null;
            appliedThinking = null;
            const updatedAt = yield* DateTime.now;
            sessionEntity = { ...sessionEntity, model: PI_INHERIT_MODEL_SLUG, updatedAt };
            yield* emit({
              type: "provider_session.updated",
              driver,
              providerSession: sessionEntity,
            });
          }
          // The "Pi default" model advertises no thinking choices of its own,
          // so an unqualified return also restores Pi's configured level
          // instead of silently keeping the effort a previous pick applied.
          if (
            thinking === undefined &&
            baselineThinking !== null &&
            (restoringModel || (appliedThinking !== null && appliedThinking !== baselineThinking))
          ) {
            yield* request({ type: "set_thinking_level", level: baselineThinking }).pipe(
              Effect.catchTags({ PiRpcError: () => Effect.void }),
            );
            appliedThinking = null;
          }
        } else if (modelDrifted || modelSelection.model !== appliedModel) {
          const slug = modelSelection.model;
          // An extension may have registered a provider since this session opened.
          if (isAmbiguousPiModel(slug) && !listedModels.has(slug)) yield* discoverModels();
          const parsed =
            findReportedPiModel(slug, [listedModels.get(slug)]) ??
            parsePiModelSlug(slug, stepCode ? flavor.defaultProvider : undefined);
          if (parsed === null) {
            return yield* protocolError(
              `${flavor.label} model '${modelSelection.model}' has no provider in its name. Pick another model`,
            );
          }
          const selectedModel = yield* request(
            { type: "set_model", provider: parsed.provider, modelId: parsed.modelId },
            PI_SESSION_TIMEOUT_MS,
          ).pipe(
            Effect.mapError((cause) =>
              cause._tag === "PiRpcError" && cause.detail?.startsWith("Model not found: ")
                ? new PiModelSelectionError({ label: flavor.label, model: slug, cause })
                : cause,
            ),
          );
          thinkingModel =
            typeof recordField(selectedModel, "reasoning") === "boolean"
              ? selectedModel
              : listedModels.get(`${parsed.provider}/${parsed.modelId}`);
          contextWindow = rememberModelContextWindow(selectedModel);
          // Pi can reset thinking when changing models, even when the saved
          // level for the new model matches what the previous model used.
          appliedThinking = null;
          appliedModel = modelSelection.model;
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, model: modelSelection.model, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver,
            providerSession: sessionEntity,
          });
        }
        if (thinking === undefined) return;
        const reasoning = recordField(thinkingModel, "reasoning");
        const known = typeof reasoning === "boolean";
        const offered =
          reasoning === false ? ["off"] : supportedPiThinkingLevelsFromModel(thinkingModel);
        const candidates = known
          ? thinkingLevelCandidates(thinking, offered)
          : PI_THINKING_LEVELS.has(thinking)
            ? [thinking]
            : [];
        for (const level of candidates) {
          if (level !== appliedThinking) {
            const accepted = yield* request({ type: "set_thinking_level", level }).pipe(
              Effect.as(true),
              Effect.catchTags({ PiRpcError: () => Effect.succeed(false) }),
            );
            if (!accepted) continue;
            appliedThinking = level;
          }
          return level === thinking
            ? undefined
            : thinkingFallbackNotice(thinking, level, flavor.label);
        }
        if (known) return thinkingFallbackNotice(thinking, undefined, flavor.label);
      });

      // Before every turn; cleanup runs on wakes too. Best effort: without it Pi compacts as before.
      const syncBackgroundCompaction = Effect.fnUntraced(function* (continuation: boolean) {
        if (yield* backgroundCompactionEnabled) {
          if (continuation) return;
          // Each turn, so a setting turned on mid-session or a reloaded extension reports too.
          yield* request({ type: "prompt", message: `/${PI_T3_COMPACTION_POINT_COMMAND}` }).pipe(
            Effect.tap(() => Effect.sync(() => (compactionPointReporting = true))),
            Effect.ignore,
          );
          return;
        }
        // Turned off since: nothing T3 handed over may outlive the setting.
        yield* clearPreparedCompaction;
        if (!compactionPointReporting) return;
        yield* request({ type: "prompt", message: `/${PI_T3_COMPACTION_POINT_COMMAND} off` }).pipe(
          Effect.tap(() => Effect.sync(() => (compactionPointReporting = false))),
          Effect.ignore,
        );
      });

      const resolvePromptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: ReadonlyArray<ChatAttachment>,
        requestLength = text.length,
      ) {
        const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
        for (const attachment of attachments) {
          // Pi hands an image to the model as it is, and a model refuses SVG, TIFF or HEIC.
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const path = host.resolveAttachmentPath(attachment);
          if (path === null) continue;
          const bytes = yield* fileSystem.readFile(path);
          images.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType: attachment.mimeType,
          });
        }
        const message = providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
        });
        // Pi's input hook sees the whole prompt including attachment paths.
        // Tell it where to scan only if other text could trigger a skill.
        const start = Math.max(0, text.length - requestLength);
        const markRequest =
          /\p{Sc}/u.test(text.slice(0, start)) || /\p{Sc}/u.test(message.slice(text.length))
            ? request({
                type: "prompt",
                message: `/${PI_T3_SKILL_RANGE_COMMAND} ${start} ${text.length} ${message.length}`,
              })
            : Effect.void;
        return { message, images, markRequest };
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        scopeUnit: Effect.sync(() => started.scopeUnit),
        backgroundJobs: Effect.sync(() => {
          const jobs: Array<{ startedAtMs: number | null }> = [];
          const addTool = (turn: ActivePiTurn, id: string) => {
            const start = turn.toolStartedAt.get(id);
            jobs.push({ startedAtMs: start ? DateTime.toEpochMillis(start) : null });
          };
          for (const { turn, toolCallId } of asyncRuns.values()) addTool(turn, toolCallId);
          for (const [id, owner] of openTools) {
            if (owner !== threadState?.activeTurn) addTool(owner, id);
          }
          if (pendingWake)
            jobs.push({ startedAtMs: DateTime.toEpochMillis(pendingWake.startedAt) });
          return jobs;
        }),
        hasPendingBackgroundWork: Effect.sync(
          () => pendingWake !== null || asyncRuns.size > 0 || hasOutlivedOpenTools(),
        ),
        hasPendingBackgroundWorkForThread: (providerThread) =>
          Effect.sync(
            () =>
              [...asyncRuns.values()].some(
                ({ turn, awaitingWake }) =>
                  !awaitingWake && turn.turnInput.providerThread.id === providerThread.id,
              ) ||
              hasOutlivedOpenTools(providerThread.id) ||
              (pendingWake !== null && pendingWake.state.providerThread.id === providerThread.id),
          ),
        getModelContextWindow: (selection) => {
          if (selection.instanceId !== options.instanceId) return undefined;
          const slug =
            selection.model === PI_INHERIT_MODEL_SLUG
              ? baselineModel === null
                ? undefined
                : `${baselineModel.provider}/${baselineModel.modelId}`
              : selection.model;
          return slug === undefined ? undefined : modelContextWindows.get(slug);
        },
        ensureThread: (threadInput) =>
          registerThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: threadInput.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          Effect.gen(function* () {
            const { nativeThreadRef, nativeConversationHeadRef } = threadInput.providerThread;
            const sessionFile = nativeThreadRef?.nativeId;
            // Pi opens a file that is gone as an empty session. A chat it has answered in would go
            // on there without its memory; refused, it gets its history as text instead.
            if (
              sessionFile != null &&
              nativeConversationHeadRef != null &&
              threadState?.providerThread.nativeThreadRef?.nativeId !== sessionFile &&
              ((initialSessionGone && sessionFile === input.initialNativeThreadId) ||
                (yield* sessionFileIsGone(sessionFile)))
            )
              return yield* protocolError(`${flavor.label}'s record of this chat is gone`);
            return yield* registerThread({
              threadId:
                threadInput.threadId ?? threadInput.providerThread.appThreadId ?? input.threadId,
              modelSelection: threadInput.modelSelection ?? input.modelSelection,
              runtimePolicy: threadInput.runtimePolicy ?? input.runtimePolicy,
              existingProviderThread: threadInput.providerThread,
            });
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        // The run executor routes a bare `/compact` here instead of startTurn.
        // Pi's start path already turns that text into the RPC compact call.
        compactThread: (turnInput) =>
          runtime.startTurn({
            ...turnInput,
            message: { ...turnInput.message, text: "/compact" },
          }),
        // Pi uses a prepared compaction at its own compaction point, mid-turn or at /compact,
        // without moving sessions, so turn start has nothing to apply.
        prepareCompaction,
        discardPreparedCompaction,
        compactionThreshold: (nativeThreadId: string) =>
          backgroundCompactionEnabled.pipe(
            Effect.map((enabled) =>
              !enabled ||
              threadState?.providerThread.nativeThreadRef?.nativeId !== nativeThreadId ||
              compactionPoint === null ||
              copyUnsupportedModels.has(compactionPoint.model)
                ? undefined
                : compactionPoint.tokens,
            ),
          ),
        startTurn: (turnInput) =>
          Effect.gen(function* () {
            if (registrationInProgress)
              return yield* protocolError("Cannot start a Pi turn during registration");
            if (rollbackBarrier !== null)
              return yield* protocolError(`Cannot start a ${flavor.label} turn during rollback`);
            const state = threadState;
            if (state === null) {
              return yield* protocolError(`${flavor.label} session has no registered thread`);
            }
            if (state.activeTurn !== null) {
              return yield* protocolError(
                `${flavor.label} provider thread ${turnInput.providerThread.id} already has an active turn`,
              );
            }
            if (!isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)) {
              return yield* protocolError(
                `${flavor.label} turn requested for a different native session`,
              );
            }
            // The orchestrator adopts a fork under its already-allocated row.
            // Future session updates must retain that authoritative identity.
            const continuation =
              turnInput.message.createdBy === "agent" &&
              turnInput.message.creationSource === "provider";
            const notice = continuation
              ? undefined
              : yield* applySelection(turnInput.modelSelection);
            if (!continuation) {
              if (stepCode) {
                const plan = turnInput.runtimePolicy.interactionMode === "plan";
                if (plan !== stepPlanMode) {
                  // Step does not expose a dedicated RPC for its plan mode. These
                  // explicit verbs neither run the model nor swallow attachments.
                  yield* request({ type: "prompt", message: plan ? "/plan on" : "/plan off" });
                }
              }
            }
            // Mirror the thread title into pi's session name so the session
            // stays identifiable in pi's own /resume listing. Best-effort:
            // naming must never block a turn.
            yield* syncBackgroundCompaction(continuation);
            if (turnInput.appThread.title !== appliedSessionName) {
              yield* request({
                type: "set_session_name",
                name: turnInput.appThread.title,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => (appliedSessionName = turnInput.appThread.title)),
                ),
                Effect.ignore,
              );
            }
            // Resolved before the turn is installed: a failure here (an
            // unreadable attachment) must not leave `activeTurn` set, which
            // would reject every later turn as already active.
            // Orchestration instructions reach pi through the T3 MCP
            // extension's before_agent_start system-prompt hook, never by
            // wrapping the user text: a wrapped first message would no
            // longer start with "/" and slash commands would stop expanding.
            const compactCommand = continuation
              ? null
              : parsePiCompactCommand(turnInput.message.text);
            const payload =
              !continuation && compactCommand === null
                ? yield* resolvePromptPayload(
                    turnInput.message.text,
                    turnInput.message.attachments,
                    turnInput.message.requestLength,
                  )
                : null;
            const startedAt = yield* DateTime.now;
            const syntheticNativeTurnId = `${state.providerThread.id}:attempt:${turnInput.attemptId}`;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: idAllocator.derive.providerTurn({
                driver,
                nativeTurnId: syntheticNativeTurnId,
              }),
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
              ...(state.providerThread.nativeThreadRef === null
                ? {}
                : { nativeThreadRef: state.providerThread.nativeThreadRef }),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            const activeTurn: ActivePiTurn = {
              turnInput,
              providerTurn,
              startedAt,
              generation: makePiGeneration(startedAt),
              itemOrdinals: new Map(),
              itemPosition: makeItemPosition(turnInput, providerTurn),
              messageOrdinal: 0,
              streamItems: new Map(),
              toolArgs: new Map(),
              toolItems: new Map(),
              nextToolOrdinal: 0,
              openSubagents: new Map(),
              toolStartedAt: new Map(),
              interrupted: false,
              nativeAborted: false,
              replyCutShort: false,
              sawAgentActivity: false,
              adoptedWake: false,
              promptMayBeCommandOnly:
                compactCommand !== null || (payload !== null && isSlashCommand(payload.message)),
              commandAcknowledged: false,
              latestCompactionAfterTokens: null,
              lastLiveUsedTokens: null,
              usage: {
                samples: 0,
                incomplete: false,
                inputTokens: 0,
                outputTokens: 0,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                hasSubagents: false,
              },
              settleProbeGeneration: 0,
              settleWhenIdle: false,
              compactionCancelled: false,
              manualCompactInFlight: compactCommand !== null,
              activeCompaction: null,
              activeProviderRetry: null,
              failure: null,
              unreadPrompt: payload?.message,
              unreadSteers: new Map(),
              rejectedPromptFailure: null,
            };
            // Only the install/send/start-event boundary excludes the event
            // pump. Earlier correlated requests must leave the pump free so
            // project trust, login, and session-switch dialogs can be shown
            // and answered instead of deadlocking the caller.
            yield* Effect.gen(function* () {
              if (
                threadState !== state ||
                state.activeTurn !== null ||
                closed ||
                stopRequested ||
                registrationInProgress ||
                rollbackBarrier !== null ||
                !isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)
              ) {
                return yield* protocolError(
                  `${flavor.label} turn ownership changed before it could start`,
                );
              }
              const wake = pendingWake?.state === state ? pendingWake : null;
              if (wake !== null && wake.state.providerThread.appThreadId !== turnInput.threadId) {
                return yield* protocolError("Pi native wake belongs to a different app thread");
              }
              if (payload !== null) yield* payload.markRequest;
              pendingWake = null;
              state.providerThread = {
                ...turnInput.providerThread,
                nativeThreadRef: state.providerThread.nativeThreadRef,
                ...(state.goal === undefined ? {} : { goal: state.goal }),
              };
              yield* releaseAsyncHolds();
              state.lastOutput = null;
              state.activeTurn = activeTurn;
              activeTurn.adoptedWake = wake !== null && !continuation;
              if (compactCommand !== null) {
                yield* connection.send(compactRpcRecord(compactCommand));
                pendingCompactResponses.push({
                  providerTurnId: providerTurn.id,
                  kind: "turn_start",
                });
              } else if (payload !== null) {
                // Pi may already be streaming before its wake reaches T3.
                // Let Pi atomically queue the prompt or start an idle run.
                yield* connection.send({
                  type: "prompt",
                  message: payload.message,
                  streamingBehavior: "steer",
                  ...(payload.images.length === 0 ? {} : { images: payload.images }),
                });
                pendingPromptResponses.push({
                  providerTurnId: providerTurn.id,
                  kind: "turn_start",
                });
              }
              yield* emit({
                type: "provider_turn.updated",
                driver,
                threadId: turnInput.threadId,
                providerTurn,
              });
              yield* showHeldNotices();
              if (notice && !reportedEfforts.has(notice)) {
                const id = `${syntheticNativeTurnId}:thinking-fallback`;
                yield* emitItemNode(activeTurn, id, "system", "completed", startedAt, startedAt);
                yield* emit({
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    ...baseItemFields(activeTurn, id, startedAt, startedAt),
                    type: "system_notice",
                    title: null,
                    status: "completed",
                    completedAt: startedAt,
                    message: notice,
                  },
                });
                reportedEfforts.add(notice);
              }
              yield* updateProviderThread(state, {
                status: "active",
                firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                lastRunOrdinal: turnInput.runOrdinal,
              });
              yield* updateProviderSession("running", null);
              if (wake !== null) {
                for (const event of wake.events) {
                  if (!continuation && event["type"] === "agent_settled") {
                    activeTurn.nativeAborted = event["aborted"] === true;
                    activeTurn.settleWhenIdle = true;
                    continue;
                  }
                  yield* handleSessionEvent(event);
                }
              } else if (continuation) {
                // A user turn, teardown, or newer binding already took the wake.
                yield* finalizeTurn(state);
              }
              if (outOfTurnExtensionErrors.length > 0) {
                yield* Queue.offer(connection.events, { type: "t3.flush_extension_errors" });
              }
            }).pipe(
              sessionEventPermit.withPermits(1),
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (state.activeTurn === activeTurn) state.activeTurn = null;
                }),
              ),
            );
            // Pi acks `prompt` only after slash-command expansion completes,
            // and extension commands may block on user dialogs indefinitely.
            // Rejections therefore return later as id-less response records
            // handled by the event pump.
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: (steerInput: ProviderAdapter.ProviderAdapterV2SteerInput) =>
          Effect.gen(function* () {
            const handBack = new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver,
              providerThreadId: steerInput.providerThread.id,
            });
            const turn = threadState?.activeTurn ?? null;
            if (turn === null || turn.providerTurn.id !== steerInput.providerTurnId) {
              return yield* handBack;
            }
            const compactCommand = parsePiCompactCommand(steerInput.message.text);
            const payload =
              compactCommand === null
                ? yield* resolvePromptPayload(
                    steerInput.message.text,
                    steerInput.message.attachments,
                    steerInput.message.requestLength,
                  )
                : null;
            // Pi can open a dialog while expanding a slash command. The event pump
            // handles those replies so steering never holds the dialog open.
            const reply = yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (threadState?.activeTurn !== turn) {
                  return yield* handBack;
                }
                if (compactCommand !== null) {
                  turn.manualCompactInFlight = true;
                  yield* connection.send(compactRpcRecord(compactCommand));
                  pendingCompactResponses.push({
                    providerTurnId: turn.providerTurn.id,
                    kind: "steer",
                  });
                } else if (payload !== null) {
                  yield* payload.markRequest;
                  const prompt = {
                    type: "prompt",
                    message: payload.message,
                    streamingBehavior: "steer",
                    ...(payload.images.length === 0 ? {} : { images: payload.images }),
                  };
                  if (!isSlashCommand(payload.message)) {
                    // Its own scope: Pi may answer after this call has stopped waiting.
                    const requestScope = yield* Scope.fork(scope);
                    const reply = yield* connection
                      .beginRequest(prompt, Infinity)
                      .pipe(Scope.provide(requestScope));
                    turn.unreadSteers.set(steerInput.message.messageId, {
                      text: payload.message,
                      queued: false,
                    });
                    turn.settleProbeGeneration += 1;
                    return yield* reply.pipe(
                      Effect.ensuring(Scope.close(requestScope, Exit.void)),
                      Effect.forkIn(scope),
                    );
                  }
                  yield* connection.send(prompt);
                  turn.unreadSteers.set(steerInput.message.messageId, {
                    text: payload.message,
                    queued: false,
                  });
                  pendingPromptResponses.push({
                    providerTurnId: turn.providerTurn.id,
                    messageId: steerInput.message.messageId,
                    kind: "steer",
                  });
                }
                turn.settleProbeGeneration += 1;
              }),
            );
            if (reply) {
              const { messageId } = steerInput.message;
              const whileActive = (update: Effect.Effect<void>) =>
                sessionEventPermit.withPermits(1)(
                  Effect.suspend(() => (threadState?.activeTurn === turn ? update : Effect.void)),
                );
              const data = yield* Fiber.join(reply).pipe(
                Effect.timeoutOption(Duration.millis(PI_REQUEST_TIMEOUT_MS)),
                Effect.onError(() => Effect.sync(() => turn.unreadSteers.delete(messageId))),
                Effect.ensuring(probeAfterSteer(turn)),
                Effect.catchIf(
                  (error) => error._tag === "PiRpcError" && error.operation === "prompt",
                  () => Effect.fail(handBack),
                ),
              );
              if (Option.isSome(data))
                return yield* whileActive(queuedSteer(turn, messageId, data.value));
              // Pi has the line and still takes it, as after an extension's slow `input` hook.
              // Failing now would make the chat send the message again, so it only stays unread.
              yield* whileActive(markSteerQueued(turn, messageId));
              yield* Fiber.await(reply).pipe(
                Effect.flatMap((answer) =>
                  whileActive(
                    Effect.gen(function* () {
                      const disposition = Exit.isSuccess(answer)
                        ? (recordString(answer.value, "disposition") ?? "queued")
                        : "refused";
                      if (disposition === "queued" || !turn.unreadSteers.delete(messageId)) return;
                      if (disposition !== "refused")
                        yield* emitSteerStatus(turn, messageId, "completed");
                      yield* probeAfterSteer(turn);
                    }),
                  ),
                ),
                Effect.forkIn(scope),
              );
            }
          }).pipe(
            Effect.scoped,
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterSteerRunUnsupportedError"
                ? cause
                : new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
        interruptTurn: (interruptInput) =>
          Effect.gen(function* () {
            const turn = threadState?.activeTurn ?? null;
            // Pi can still own a buffered wake, a nested tool or an async workflow after settlement.
            if (turn === null && interruptInput.requestRuntimeRestart === true) {
              return yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    !threadState ||
                    threadState.activeTurn ||
                    threadState.providerThread.id !== interruptInput.providerThread.id
                  )
                    return;
                  if (pendingWake) return yield* stopPendingWake(pendingWake);
                  if (
                    !hasOutlivedOpenTools(interruptInput.providerThread.id) &&
                    ![...asyncRuns.values()].some(
                      ({ turn }) =>
                        turn.turnInput.providerThread.id === interruptInput.providerThread.id,
                    )
                  )
                    return;
                  stopRequested = true;
                  yield* cancelPendingPrompts(yield* DateTime.now);
                  yield* connection.terminate;
                }),
              );
            }
            if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
              return yield* protocolError(
                `${flavor.label} turn ${interruptInput.providerTurnId} is not active`,
              );
            }
            // Abort alone can run a queued steer immediately or on the next prompt.
            // Older Pi versions reject clear_queue, so always proceed to Stop.
            const clearQueue = request({ type: "clear_queue" }, 2_000).pipe(Effect.ignore);
            turn.interrupted = true;
            if (
              interruptInput.requestRuntimeRestart === true ||
              turn.settleWhenIdle ||
              turn.activeCompaction !== null ||
              turn.manualCompactInFlight
            ) {
              // Pi's generic abort does not cancel manual compaction. Terminate
              // so Stop covers user /compact as well as detached recovery compact.
              stopRequested = true;
              if (interruptInput.requestRuntimeRestart === true && !turn.settleWhenIdle) {
                yield* clearQueue;
                yield* request({ type: "abort" }, 2_000).pipe(Effect.ignore);
              }
              // Terminating fails every later request, so read the stopped
              // turn's session-tree refs first: rolling back past this turn
              // forks at its user entry. Holding the event permit also lets a
              // finalize that is already reading them finish before the kill.
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  const state = threadState;
                  if (state?.activeTurn === turn) {
                    // Probes answered before Stop may carry a session file the extension already left.
                    turn.settleProbeGeneration += 1;
                    const liveState = yield* request({ type: "get_state" }, 2_000).pipe(
                      Effect.orElseSucceed(() => undefined),
                    );
                    adoptLiveSessionFile(state, liveState);
                    if (turn.stopTreeRefs === undefined) {
                      turn.stopTreeRefs = yield* captureTurnTreeRefs(2_000);
                    }
                  }
                  yield* connection.terminate;
                }),
              );
              return;
            }
            yield* clearQueue;
            if (threadState?.activeTurn !== turn) return;
            yield* request({ type: "abort" }).pipe(
              Effect.tapError(() => Effect.sync(() => (turn.interrupted = false))),
            );
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver,
                  providerThreadId: interruptInput.providerThread.id,
                  providerTurnId: interruptInput.providerTurnId,
                  cause,
                }),
            ),
          ),
        respondToRuntimeRequest: (requestInput) =>
          Effect.gen(function* () {
            const pending = pendingPrompts.get(String(requestInput.requestId));
            if (pending === undefined) {
              return yield* protocolError(
                `No pending Pi extension request ${requestInput.requestId}`,
              );
            }
            const answeredAt = yield* DateTime.now;
            if (
              pending.expiresAt !== null &&
              DateTime.toEpochMillis(answeredAt) >= pending.expiresAt
            ) {
              pendingPrompts.delete(String(requestInput.requestId));
              yield* cancelPrompt(pending, answeredAt);
              return yield* protocolError(
                `Pi extension request ${requestInput.requestId} has expired`,
              );
            }
            let response = piUiResponse(pending, requestInput.decision, requestInput.answers);
            const route = pending.customAnswerRoute;
            if (
              route !== undefined &&
              typeof response["value"] === "string" &&
              response["value"].trim().length > 0 &&
              !route.optionLines.includes(response["value"])
            ) {
              customAnswerFollowUps.set(route.followUpTitlePrefix, [
                ...(customAnswerFollowUps.get(route.followUpTitlePrefix) ?? []),
                response["value"],
              ]);
              response = { value: route.sentinel };
            }
            yield* connection.send({
              type: "extension_ui_response",
              id: pending.nativeRequestId,
              ...response,
            });
            // Dropped only once Pi has the answer, so a failed send leaves the
            // request retryable and still cancellable during teardown.
            pendingPrompts.delete(String(requestInput.requestId));
            if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
            if (pending.method === "confirm" && requestInput.decision === "acceptForSession") {
              sessionApprovals.add(pending.approvalKey);
            }
            const resolvedAt = yield* DateTime.now;
            pending.runtimeRequest = {
              ...pending.runtimeRequest,
              status: "resolved",
              resolvedAt,
            };
            yield* emit({
              type: "runtime_request.updated",
              driver,
              threadId: pending.node.threadId,
              runtimeRequest: pending.runtimeRequest,
            });
            yield* emit({
              type: "node.updated",
              driver,
              node: { ...pending.node, status: "completed", completedAt: resolvedAt },
            });
            yield* emit({
              type: "turn_item.updated",
              driver,
              turnItem: {
                ...pending.turnItem,
                status: "completed",
                completedAt: resolvedAt,
                updatedAt: resolvedAt,
              },
            });
          }).pipe(
            sessionEventPermit.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver,
                  requestId: requestInput.requestId,
                  cause,
                }),
            ),
          ),
        hasRestartPrompt: ({ providerThread, turn }) =>
          Effect.gen(function* () {
            // Writing the prompt to stdin precedes Pi saving it. Only the active branch
            // since the last settled turn can tell us whether it made it to the session.
            const file = turn.nativeThreadRef?.nativeId;
            const state = threadState;
            if (
              file == null ||
              file !== providerThread.nativeThreadRef?.nativeId ||
              file !== state?.providerThread.nativeThreadRef?.nativeId ||
              state.activeTurn !== null
            )
              return;
            const head = providerThread.nativeConversationHeadRef?.nativeId ?? null;
            const listing = yield* listSessionEntries(head, PI_REQUEST_TIMEOUT_MS);
            if (
              !listing ||
              threadState !== state ||
              state.activeTurn !== null ||
              state.providerThread.nativeThreadRef?.nativeId !== file
            )
              return;
            const branch = walkPiBranch(listing.entries, listing.leafId, head);
            return branch?.reachedStop ? branch.userEntryIds.length > 0 : undefined;
          }),
        readThreadSnapshot: (snapshotInput) =>
          Effect.gen(function* () {
            const state = threadState;
            const boundNativeId = state?.providerThread.nativeThreadRef?.nativeId;
            const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
            if (state === null || wantedNativeId == null || boundNativeId !== wantedNativeId) {
              return yield* protocolError(
                "Pi snapshot requested for a thread this session does not host",
              );
            }
            // get_messages is Pi's active-branch view. get_entries returns the
            // whole session tree, including abandoned branches after /tree or
            // fork, which would leak discarded conversation into handoffs.
            const messagesData = yield* request({ type: "get_messages" });
            const activeMessages = recordField(messagesData, "messages");
            const threadId = state.providerThread.appThreadId ?? input.threadId;
            const messages = (Array.isArray(activeMessages) ? activeMessages : []).flatMap(
              (message, index) => {
                const role = recordString(message, "role");
                if (role !== "user" && role !== "assistant") return [];
                const text = contentText(recordField(message, "content"));
                if (text.length === 0) return [];
                const timestamp = recordNumber(message, "timestamp");
                const at = Option.getOrElse(
                  DateTime.make(timestamp ?? Number.NaN),
                  () => state.providerThread.createdAt,
                );
                return [
                  {
                    id: idAllocator.derive.messageFromProviderItem({
                      driver,
                      // RPC messages do not expose session-tree entry ids. The
                      // active-branch index is stable for the lifetime of this
                      // snapshot and keeps abandoned branch ids out of it.
                      nativeItemId: `${wantedNativeId}:snapshot-message:${index}`,
                    }),
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: role as "user" | "assistant",
                    text,
                    attachments: [],
                    streaming: false,
                    createdBy: role === "user" ? ("user" as const) : ("agent" as const),
                    creationSource: "provider" as const,
                    createdAt: at,
                    updatedAt: at,
                  },
                ];
              },
            );
            return {
              providerThread: state.providerThread,
              messages,
              runtimeRequests: [],
            };
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver,
                  providerThreadId: snapshotInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (rollbackInput) =>
          Effect.gen(function* () {
            if (registrationInProgress)
              return yield* protocolError("Cannot roll back a Pi thread during registration");
            // An idle release loses the attachment. Only publish the restored checkpoint.
            if (
              threadState === null &&
              rollbackInput.providerThread.nativeThreadRef?.nativeId != null
            ) {
              yield* registerThread(
                {
                  threadId: rollbackInput.providerThread.appThreadId ?? input.threadId,
                  existingProviderThread: rollbackInput.providerThread,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                },
                false,
              );
            }
            const state = threadState;
            if (state === null) {
              return yield* protocolError(`${flavor.label} session has no registered thread`);
            }
            if (state.providerThread.id !== rollbackInput.providerThread.id) {
              return yield* protocolError(
                "Pi rollback requested for a thread this session does not host",
              );
            }
            if (state.activeTurn !== null) {
              return yield* protocolError(
                `Cannot roll back while a ${flavor.label} turn is active`,
              );
            }
            if (pendingWake !== null) {
              return yield* protocolError("Cannot roll back while native Pi work awaits a turn");
            }
            // `fork(entryId)` re-roots the active branch before that user
            // message, so the rollback boundary is the first user entry of
            // the earliest turn being discarded.
            const target =
              rollbackInput.target.type === "thread_start"
                ? null
                : rollbackInput.target.providerTurn;
            const targetFile = target?.nativeThreadRef?.nativeId ?? undefined;
            const boundaryIn = (file?: string) =>
              piForkBoundary(
                piBoundaryAfter(rollbackInput.providerThreadTurns, target?.ordinal ?? 0, file),
                target,
              );
            const firstBoundary = boundaryIn();
            return yield* Effect.acquireUseRelease(
              sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    registrationInProgress ||
                    rollbackBarrier !== null ||
                    threadState !== state ||
                    state.activeTurn !== null ||
                    pendingWake !== null ||
                    closed ||
                    stopRequested
                  )
                    return yield* protocolError(
                      "Pi rollback ownership changed before its fork could start",
                    );
                  const barrier = yield* Deferred.make<
                    void,
                    ProviderAdapter.ProviderAdapterProtocolError
                  >();
                  // Forking restarts extensions. Their startup notices do not belong to the discarded turn.
                  state.lastOutput = null;
                  rollbackBarrier = barrier;
                  return barrier;
                }),
              ),
              (barrier) => {
                let switchedSession = false;
                return Effect.gen(function* () {
                  const currentFile = state.providerThread.nativeThreadRef?.nativeId;
                  const isCurrentFile = (file: string) =>
                    currentFile != null &&
                    path.resolve(cwd, file) === path.resolve(cwd, currentFile);
                  const targetPath =
                    targetFile === undefined ? undefined : path.resolve(cwd, targetFile);
                  const isTargetFile = (file: string | null | undefined) =>
                    file != null && path.resolve(cwd, file) === targetPath;
                  const boundaryFile =
                    firstBoundary.type === "nothing"
                      ? undefined
                      : firstBoundary.turn.nativeThreadRef?.nativeId;
                  let boundary = firstBoundary;
                  let sourceFile = targetFile ?? boundaryFile;
                  let recoveredLegacySource: PiHistoricalCheckpoint | undefined;
                  const readEntries = request({ type: "get_entries" });
                  const readCurrentEntries = yield* Effect.cached(readEntries);
                  const targetId = piTurnEntryId(target);
                  if (
                    targetFile !== undefined &&
                    boundaryFile != null &&
                    !isTargetFile(boundaryFile)
                  ) {
                    // A previous fork can carry the checkpoint into the session with the discard boundary.
                    const listing =
                      targetId === undefined
                        ? null
                        : isCurrentFile(boundaryFile)
                          ? piSessionListing(yield* readCurrentEntries)
                          : yield* readSessionFile(path.resolve(cwd, boundaryFile));
                    const boundaryId =
                      firstBoundary.type === "entry" ? firstBoundary.entryId : null;
                    if (
                      targetId !== undefined &&
                      listing !== null &&
                      listing.entries.has(targetId) &&
                      (boundaryId === null ||
                        (listing.entries.has(boundaryId) &&
                          walkPiBranch(listing.entries, listing.leafId, boundaryId)?.reachedStop ===
                            true)) &&
                      walkPiBranch(listing.entries, boundaryId ?? listing.leafId, targetId)
                        ?.reachedStop === true
                    ) {
                      sourceFile = boundaryFile;
                    } else {
                      boundary = boundaryIn(targetFile);
                    }
                  }
                  if (
                    sourceFile == null &&
                    currentFile != null &&
                    boundary.type === "entry" &&
                    piTurnEntryId(boundary.target) !== undefined &&
                    boundary.target?.startedAt != null &&
                    boundary.target.completedAt !== null &&
                    boundary.turn.completedAt !== null
                  ) {
                    // The persisted file avoids sending the whole tree over RPC before forking.
                    const live = yield* readSessionFile(path.resolve(cwd, currentFile));
                    if (live !== null && !live.entries.has(boundary.entryId)) {
                      sourceFile = yield* findHistoricalForkSession(
                        currentFile,
                        boundary.target,
                        boundary.turn,
                        boundary.entryId,
                      );
                    }
                  }
                  const candidateFile = sourceFile ?? currentFile;
                  if (
                    targetFile === undefined &&
                    candidateFile != null &&
                    targetId !== undefined &&
                    target?.startedAt != null &&
                    target.completedAt !== null
                  ) {
                    const resolvedCandidate = path.resolve(cwd, candidateFile);
                    const listing = isCurrentFile(candidateFile)
                      ? piSessionListing(yield* readCurrentEntries)
                      : yield* readSessionFile(resolvedCandidate);
                    if (listing === null)
                      return yield* protocolError(
                        "Pi rollback could not verify the retained session head",
                      );
                    const boundaryId = boundary.type === "entry" ? boundary.entryId : undefined;
                    if (
                      !listing.entries.has(targetId) ||
                      (boundaryId === undefined
                        ? walkPiBranch(listing.entries, listing.leafId, targetId)?.reachedStop !==
                          true
                        : !listing.entries.has(boundaryId))
                    ) {
                      const previousTurn = rollbackInput.providerThreadTurns
                        .filter((turn) => turn.ordinal < target.ordinal)
                        .sort((a, b) => b.ordinal - a.ordinal)[0];
                      const earliestPromptAt =
                        previousTurn?.completedAt ?? rollbackInput.providerThread.createdAt;
                      recoveredLegacySource = yield* findHistoricalCheckpointSession(
                        resolvedCandidate,
                        targetId,
                        DateTime.min(earliestPromptAt, target.startedAt),
                        target.completedAt,
                      );
                      if (recoveredLegacySource === undefined)
                        return yield* protocolError("Pi rollback entry was not found in a session");
                      sourceFile = recoveredLegacySource.file;
                      boundary = { type: "nothing" };
                    } else if (
                      boundaryId !== undefined &&
                      (boundaryId === targetId ||
                        walkPiBranch(listing.entries, boundaryId, targetId)?.reachedStop !== true)
                    ) {
                      return yield* protocolError(
                        "Pi rollback could not verify the retained session head",
                      );
                    }
                  }
                  let switchedTo: string | undefined;
                  if (sourceFile != null && !isCurrentFile(sourceFile)) {
                    switchedTo = yield* sessionFileInCwd(
                      sourceFile,
                      rollbackInput.providerThread.appThreadId ?? input.threadId,
                    );
                    // Pi can change files before its switch response arrives.
                    switchedSession = true;
                    const switched = yield* lifecycleRequest({
                      type: "switch_session",
                      sessionPath: switchedTo,
                    });
                    if (recordField(switched, "cancelled") === true) {
                      switchedSession = false;
                      return yield* protocolError("A Pi extension cancelled the session switch");
                    }
                    const attached = recordString(
                      yield* request({ type: "get_state" }),
                      "sessionFile",
                    );
                    if (
                      attached === undefined ||
                      path.resolve(cwd, attached) !== path.resolve(cwd, switchedTo)
                    ) {
                      return yield* protocolError(
                        "Pi rollback did not attach the source session file",
                      );
                    }
                  }
                  const leftTargetFile =
                    target !== null &&
                    isTargetFile(sourceFile) &&
                    rollbackInput.providerThreadTurns.some((turn) => {
                      const file = turn.nativeThreadRef?.nativeId;
                      return turn.ordinal > target.ordinal && file != null && !isTargetFile(file);
                    });
                  const verifySource =
                    leftTargetFile || (boundary.type === "nothing" && switchedTo !== undefined);
                  if (
                    boundary.type === "nothing" &&
                    !verifySource &&
                    recoveredLegacySource === undefined
                  ) {
                    return piThreadSnapshot(state.providerThread);
                  }
                  let forkEntryId: string | undefined;
                  let sourceEntries = switchedTo === undefined ? readCurrentEntries : readEntries;
                  if (recoveredLegacySource !== undefined) {
                    const listing = piSessionListing(yield* sourceEntries);
                    const completedAt = target?.completedAt;
                    const retained =
                      listing !== null && targetId !== undefined
                        ? piRetainedCheckpoint(
                            listing,
                            targetId,
                            completedAt == null ? undefined : DateTime.toEpochMillis(completedAt),
                          )
                        : undefined;
                    if (
                      listing === null ||
                      retained === undefined ||
                      !piSameHistory(
                        listing,
                        retained.headId,
                        recoveredLegacySource.listing,
                        recoveredLegacySource.retained.headId,
                      )
                    )
                      return yield* protocolError(
                        "Pi rollback could not verify the retained session head",
                      );
                    forkEntryId = retained.forkEntryId;
                  } else if (verifySource) {
                    const data = yield* sourceEntries;
                    sourceEntries = Effect.succeed(data);
                    const listing = piSessionListing(data);
                    // Without a captured checkpoint prompt, verify back to an earlier retained
                    // prompt in the same file or to the root if none was captured.
                    const anchorId =
                      targetId ??
                      piTurnEntryId(
                        rollbackInput.providerThreadTurns
                          .filter(
                            (turn) =>
                              target !== null &&
                              turn.ordinal < target.ordinal &&
                              isTargetFile(turn.nativeThreadRef?.nativeId) &&
                              piTurnEntryId(turn) !== undefined,
                          )
                          .sort((a, b) => b.ordinal - a.ordinal)[0],
                      ) ??
                      null;
                    const walk =
                      listing !== null && (anchorId === null || listing.entries.has(anchorId))
                        ? walkPiBranch(listing.entries, listing.leafId, anchorId)
                        : null;
                    if (listing === null || walk?.reachedStop !== true)
                      return yield* protocolError(
                        "Pi rollback could not verify the retained session head",
                      );
                    // A handoff can leave a prompt before the next recorded turn in this file.
                    for (const id of walk.userEntryIds.toReversed()) {
                      if (boundary.type === "entry" && id === boundary.entryId) {
                        forkEntryId = id;
                        break;
                      }
                      const timestamp = listing.entries.get(id)?.timestamp;
                      if (timestamp == null || target?.completedAt == null)
                        return yield* protocolError(
                          "Pi rollback could not verify the retained session head",
                        );
                      if (timestamp >= DateTime.toEpochMillis(target.completedAt)) {
                        forkEntryId = id;
                        break;
                      }
                    }
                  }
                  if (forkEntryId === undefined && boundary.type !== "nothing") {
                    forkEntryId = yield* piForkEntry(
                      boundary,
                      rollbackInput.providerThread.createdAt,
                      sourceEntries,
                    );
                  }
                  if (forkEntryId !== undefined) {
                    const forkData = yield* lifecycleRequest({
                      type: "fork",
                      entryId: forkEntryId,
                    });
                    if (recordField(forkData, "cancelled") === true)
                      return yield* protocolError("A Pi extension cancelled the session fork");
                  }
                  const forkState = yield* request({ type: "get_state" }).pipe(
                    Effect.onError(() =>
                      Effect.sync(() => {
                        threadState = null;
                      }),
                    ),
                  );
                  const forkSessionFile = recordString(forkState, "sessionFile");
                  if (forkSessionFile === undefined) {
                    threadState = null;
                    return yield* protocolError("Pi fork did not return a persisted session file");
                  }
                  const entriesData = yield* request({ type: "get_entries" }).pipe(
                    Effect.orElseSucceed(() => undefined),
                  );
                  const leafId = recordString(entriesData, "leafId") ?? null;
                  if (recoveredLegacySource !== undefined) {
                    const listing = piSessionListing(entriesData);
                    if (
                      listing === null ||
                      !piSameHistory(
                        listing,
                        leafId,
                        recoveredLegacySource.listing,
                        recoveredLegacySource.retained.headId,
                      )
                    ) {
                      threadState = null;
                      return yield* protocolError(
                        "Pi rollback could not verify the retained session head",
                      );
                    }
                  }
                  // RPC responses bypass the pump. Drain preceding native events
                  // before deciding whether this fork can replace their binding.
                  const queued = yield* Queue.offer(connection.events, {
                    type: "t3.rollback_barrier",
                    barrier,
                  });
                  if (!queued) return yield* protocolError("Pi transport closed during rollback");
                  yield* Deferred.await(barrier);
                  return yield* sessionEventPermit.withPermits(1)(
                    Effect.gen(function* () {
                      if (pendingWake !== null) {
                        yield* stopPendingWake(pendingWake);
                        return yield* protocolError(
                          "Native Pi work started while rollback was changing the session",
                        );
                      }
                      if (
                        threadState !== state ||
                        state.activeTurn !== null ||
                        closed ||
                        stopRequested
                      )
                        return yield* protocolError(
                          "Pi rollback ownership changed during its fork",
                        );
                      lastNativeThreadId = forkSessionFile;
                      appliedModel = null;
                      appliedThinking = null;
                      appliedSessionName = null;
                      lastKnownLeaf = leafId;
                      leafCursorStale = entriesData === undefined;
                      yield* updateProviderThread(state, {
                        nativeThreadRef: providerRef(forkSessionFile),
                        nativeConversationHeadRef: leafId === null ? null : providerRef(leafId),
                      });
                      rollbackBarrier = null;
                      return piThreadSnapshot(state.providerThread);
                    }),
                  );
                }).pipe(
                  Effect.onError(() => (switchedSession ? connection.terminate : Effect.void)),
                  Effect.onInterrupt(() => connection.terminate),
                );
              },
              (barrier) =>
                Effect.sync(() => {
                  if (rollbackBarrier === barrier) rollbackBarrier = null;
                }),
            );
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
            ),
          ),
        forkThread: (forkInput) =>
          Effect.gen(function* () {
            if (threadState?.activeTurn != null) {
              return yield* protocolError(`Cannot fork while a ${flavor.label} turn is active`);
            }
            const source = forkInput.sourceProviderThread;
            const currentFile = source.nativeThreadRef?.nativeId;
            if (currentFile == null)
              return yield* protocolError("Pi fork source has no session file");
            const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
              (turn) => turn.providerThreadId === source.id,
            );
            const target = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
            if (forkInput.providerTurnId !== undefined && target === undefined) {
              return yield* protocolError("Pi fork target turn is missing");
            }
            const targetFile = target?.nativeThreadRef?.nativeId ?? undefined;
            const boundary =
              target === undefined
                ? undefined
                : piBoundaryAfter(sourceTurns, target.ordinal, targetFile);
            const forkPoint = {
              boundary: piForkBoundary(boundary, target ?? null),
              createdAt: source.createdAt,
            };
            const boundaryFile = boundary?.nativeThreadRef?.nativeId;
            const sourceFile = targetFile ?? boundaryFile ?? currentFile;
            const fork = (file: string) =>
              forkSessionIntoCwd(file, forkPoint, forkInput.targetThreadId);
            const nativeId = yield* fork(sourceFile).pipe(
              Effect.catchTags({
                PiRpcError: (error) => {
                  if (
                    target === undefined ||
                    boundary === undefined ||
                    forkPoint.boundary.type !== "entry" ||
                    targetFile !== undefined ||
                    boundaryFile != null ||
                    error.operation !== "fork" ||
                    error.detail !== "Invalid entry ID for forking"
                  ) {
                    return Effect.fail(error);
                  }
                  return findHistoricalForkSession(
                    currentFile,
                    target,
                    boundary,
                    forkPoint.boundary.entryId,
                  ).pipe(
                    Effect.flatMap((file) =>
                      file === undefined ? Effect.fail(error) : fork(file),
                    ),
                  );
                },
              }),
            );
            const now = yield* DateTime.now;
            return yield* registerThread(
              {
                threadId: forkInput.targetThreadId,
                modelSelection: forkInput.modelSelection ?? input.modelSelection,
                runtimePolicy: forkInput.runtimePolicy ?? input.runtimePolicy,
                existingProviderThread: {
                  ...source,
                  id: idAllocator.derive.providerThread({
                    driver,
                    nativeThreadId: nativeId,
                  }),
                  appThreadId: forkInput.targetThreadId,
                  providerSessionId: input.providerSessionId,
                  providerInstanceId: options.instanceId,
                  ownerNodeId: forkInput.ownerNodeId ?? null,
                  nativeThreadRef: providerRef(nativeId),
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  pendingBackgroundTasks: [],
                  forkedFrom: {
                    providerThreadId: source.id,
                    ...(forkInput.providerTurnId === undefined
                      ? {}
                      : { providerTurnId: forkInput.providerTurnId }),
                  },
                  createdAt: now,
                  updatedAt: now,
                },
              },
              false,
            );
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver,
                  providerThreadId: forkInput.sourceProviderThread.id,
                  cause,
                }),
            ),
          ),
      };
      return runtime;
    }),
  });
});

/** The files an `apply_patch` call names. */
function stepPatchChanges(patch: string) {
  const changes: Array<{ operation: string; path: string; oldPath?: string }> = [];
  for (const line of patch.split("\n")) {
    const [, operation, path] =
      /^\*\*\* (Add|Update|Delete|Move)(?: File| to): (.*\S)/.exec(line) ?? [];
    if (operation === undefined || path === undefined) continue;
    const last = changes.at(-1);
    if (operation !== "Move") changes.push({ operation: operation.toLowerCase(), path });
    else if (last !== undefined)
      changes[changes.length - 1] = { ...last, path, oldPath: last.path };
  }
  return changes;
}

function stepPatchDiff(details: unknown): string | undefined {
  const operations = recordField(details, "operations");
  const diff = (Array.isArray(operations) ? operations : [])
    .map((operation) => recordString(recordField(operation, "change"), "patch") ?? "")
    .join("");
  return diff.length > 0 ? diff : undefined;
}

function stepLaneTask(result: unknown): OpenPiSubagent {
  return {
    agent: recordString(result, "agent") ?? "agent",
    description: recordString(result, "description") || undefined,
    task: recordString(result, "task") ?? "",
    model: recordString(result, "model") ?? null,
  };
}

function stepLaneTaskStatus(status: string | undefined): OrchestrationV2Subagent["status"] {
  switch (status) {
    case "failed":
      return "failed";
    case "aborted":
      return "interrupted";
    case "queued":
    case "running":
    case "skipped":
      return "cancelled";
    default:
      return "completed";
  }
}

/** Why a task of a lane failed, as Step Code's report on the lane says it. */
function stepLaneFailure(detail: string, index: number, agent: string): string | undefined {
  const label = `- task ${index + 1} (${agent}): `;
  return /(?:^|\n\n)Failure reasons:\n([\s\S]*?)(?:\n\n|$)/
    .exec(detail)?.[1]
    ?.split("\n")
    .find((line) => line.startsWith(label))
    ?.slice(label.length);
}

const isStepGoalStatus = Schema.is(OrchestrationV2ProviderGoalStatus);

/** The goal as Step Code saves it after each change. Null once it is cleared. */
function stepGoal(data: unknown): OrchestrationV2ProviderGoal | null | undefined {
  if (recordField(data, "cleared") === true) return null;
  const objective = recordString(data, "objective")?.trim();
  const status = recordField(data, "status");
  if (!objective || !isStepGoalStatus(status)) return undefined;
  const tokensUsed = nonNegativeInteger(data, "tokensUsed");
  const tokenBudget = nonNegativeInteger(data, "tokenBudget");
  const timeUsedSeconds = nonNegativeInteger(data, "timeUsedSeconds");
  return {
    objective,
    status,
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(timeUsedSeconds === undefined ? {} : { timeUsedSeconds }),
  };
}

/** Step Code writes its notices for the model: in tags, escaped, with orders at the end. */
function stepNoticeText(content: string): string {
  const [, body] = /^<([a-z-]+)(?: [^>]*)?>([\s\S]*)<\/\1>\s*$/.exec(content)?.slice(1) ?? [];
  if (body === undefined) return content;
  const text = body
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    // What a lane cost and where its transcripts are.
    .replace(/\n\nMode: \w+; elapsed [\s\S]*$/, "")
    .trim();
  const [, command, exit, output] =
    /^Background command finished: ([\s\S]*?)\nExit status: (.*)\nDirectory: .*\nLog: .*\nLast output:\s([\s\S]*?)\nThis notice is /.exec(
      text,
    ) ?? [];
  if (command === undefined || exit === undefined) return text;
  const ended = exit.startsWith("0 ")
    ? "Background command finished"
    : exit.startsWith("terminated")
      ? `Background command ${exit}`
      : `Background command failed with exit code ${exit.split(" ")[0]}`;
  return output === undefined || output.startsWith("(nothing captured yet")
    ? `${ended}: ${command}`
    : `${ended}: ${command}\n\n${output}`;
}

const PI_SUBAGENT_ASYNC_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
function piAsyncSubagentStatus(
  state: string | undefined,
): OrchestrationV2Subagent["status"] | undefined {
  switch (state) {
    case "queued":
      return "pending";
    case "running":
      return "running";
    case "paused":
      // The run has ended; only a new request resumes it.
      return "idle";
    case "complete":
    case "partial":
      return "completed";
    case "failed":
    case "rejected":
      return "failed";
    case "stopped":
      return "interrupted";
    default:
      return undefined;
  }
}

const decodeSessionLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface PiSessionEntry {
  readonly parentId: string | null;
  readonly isLabel: boolean;
  readonly isUserMessage: boolean;
  readonly timestamp: number | null;
}

interface PiSessionListing {
  readonly entries: ReadonlyMap<string, PiSessionEntry>;
  readonly leafId: string | null;
}

function piSessionListing(data: unknown): PiSessionListing | null {
  const leafId = recordField(data, "leafId");
  const entries = piSessionEntries(recordField(data, "entries"));
  return entries !== null && (typeof leafId === "string" || leafId === null)
    ? { entries, leafId }
    : null;
}

/** Index a `get_entries` listing, rejecting ambiguous ancestry. */
function piSessionEntries(entries: unknown): ReadonlyMap<string, PiSessionEntry> | null {
  if (!Array.isArray(entries)) return null;
  const byId = new Map<string, PiSessionEntry>();
  for (const raw of entries) {
    const entry = readPiSessionEntry(raw);
    if (entry === null || byId.has(entry[0])) return null;
    byId.set(...entry);
  }
  return byId;
}

function readPiSessionEntry(entry: unknown): [string, PiSessionEntry] | null {
  const id = recordString(entry, "id");
  const parentId = recordField(entry, "parentId");
  if (id === undefined || (parentId !== null && typeof parentId !== "string")) return null;
  const timestamp = recordString(entry, "timestamp");
  return [
    id,
    {
      parentId,
      isLabel: recordField(entry, "type") === "label",
      isUserMessage:
        recordField(entry, "type") === "message" &&
        recordString(recordField(entry, "message"), "role") === "user",
      timestamp:
        timestamp === undefined
          ? null
          : Option.getOrNull(Option.map(DateTime.make(timestamp), DateTime.toEpochMillis)),
    },
  ];
}

function piUserEntryInWindow(entry: PiSessionEntry | undefined, from: number, to: number): boolean {
  return (
    !!entry?.isUserMessage &&
    entry.timestamp != null &&
    entry.timestamp >= from &&
    entry.timestamp <= to
  );
}

function piTurnEntryId(turn: OrchestrationV2ProviderTurn | null | undefined): string | undefined {
  const ref = turn?.nativeTurnRef;
  return ref?.strength === "strong" ? (ref.nativeId ?? undefined) : undefined;
}

/**
 * Walk pi's active branch from `leafId` towards the root through `entries`,
 * stopping at `stopAt`. Returns how many entries it passed, the user entries
 * among them (newest first), and whether the walk reached `stopAt`. Leaving a
 * partial listing anywhere else means the branch does not descend from `stopAt`.
 * Returns null when the `parentId` chain loops, which only corrupted session
 * data can produce; callers treat that like a failed listing.
 */
function walkPiBranch(
  entries: ReadonlyMap<string, PiSessionEntry>,
  leafId: string | null,
  stopAt: string | null,
): {
  readonly entryCount: number;
  readonly userEntryIds: ReadonlyArray<string>;
  readonly reachedStop: boolean;
} | null {
  const visited = new Set<string>();
  const userEntryIds: Array<string> = [];
  let current = leafId;
  while (current !== null && current !== stopAt) {
    const entry = entries.get(current);
    if (entry === undefined) break;
    if (visited.has(current)) return null;
    visited.add(current);
    if (entry.isUserMessage) userEntryIds.push(current);
    current = entry.parentId;
  }
  return { entryCount: visited.size, userEntryIds, reachedStop: current === stopAt };
}

interface PiRetainedCheckpoint {
  readonly headId: string;
  readonly forkEntryId?: string;
}

interface PiHistoricalCheckpoint {
  readonly file: string;
  readonly listing: PiSessionListing;
  readonly retained: PiRetainedCheckpoint;
}

function piRetainedCheckpoint(
  listing: PiSessionListing,
  targetId: string,
  completedAt: number | undefined,
): PiRetainedCheckpoint | undefined {
  const walk = walkPiBranch(listing.entries, listing.leafId, targetId);
  if (listing.leafId === null || walk?.reachedStop !== true || !listing.entries.has(targetId))
    return undefined;
  // An extension can leave later prompts in the source. Keep steers within the retained turn.
  for (const id of walk.userEntryIds.toReversed()) {
    const entry = listing.entries.get(id);
    if (entry?.timestamp == null || completedAt === undefined) return undefined;
    if (entry.timestamp >= completedAt)
      return entry.parentId === null ? undefined : { headId: entry.parentId, forkEntryId: id };
  }
  return { headId: listing.leafId };
}

// Pi's fork drops label entries from the copied path and re-adds them with new ids at the leaf.
function piSameHistory(
  a: PiSessionListing,
  aHead: string | null,
  b: PiSessionListing,
  bHead: string | null,
): boolean {
  const aPath = piContentPath(a, aHead);
  const bPath = piContentPath(b, bHead);
  return (
    aPath !== null &&
    bPath !== null &&
    aPath.length === bPath.length &&
    aPath.every((id, index) => id === bPath[index])
  );
}

function piContentPath(listing: PiSessionListing, headId: string | null): Array<string> | null {
  const path: Array<string> = [];
  const visited = new Set<string>();
  for (let id = headId; id !== null;) {
    const entry = listing.entries.get(id);
    if (entry === undefined || visited.has(id)) return null;
    visited.add(id);
    if (!entry.isLabel) path.push(id);
    id = entry.parentId;
  }
  return path;
}

type PiForkBoundary =
  | {
      readonly type: "entry";
      readonly entryId: string;
      readonly turn: OrchestrationV2ProviderTurn;
      readonly target: OrchestrationV2ProviderTurn | null;
    }
  | { readonly type: "nothing" }
  | {
      readonly type: "uncaptured";
      readonly turn: OrchestrationV2ProviderTurn;
      readonly target: OrchestrationV2ProviderTurn | null;
    };

/**
 * Turns without a ref left nothing on the active branch, so the boundary is the first discarded
 * turn that has one. `uncaptured` is a boundary turn still carrying its synthetic ref (only
 * `captureTurnTreeRefs` records strong ones); `piForkEntry` locates it in the session tree.
 */
function piForkBoundary(
  boundary: OrchestrationV2ProviderTurn | undefined,
  target: OrchestrationV2ProviderTurn | null,
): PiForkBoundary {
  if (!boundary || !boundary.nativeTurnRef) return { type: "nothing" };
  const entryId = piTurnEntryId(boundary);
  return entryId === undefined
    ? { type: "uncaptured", turn: boundary, target }
    : { type: "entry", entryId, turn: boundary, target };
}

function piBoundaryAfter(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  ordinal: number,
  sessionFile?: string,
) {
  return turns
    .filter(
      (turn) =>
        turn.ordinal > ordinal &&
        turn.nativeTurnRef !== null &&
        (sessionFile === undefined || turn.nativeThreadRef?.nativeId === sessionFile),
    )
    .sort((a, b) => a.ordinal - b.ordinal)[0];
}

/**
 * Pi shares the server clock. An adopted wake can precede its T3 turn, so search from the target
 * turn's end through the boundary turn's end. A boundary turn still running has no end yet, so
 * the window stays open through the tree read. At thread start, use the earlier of thread
 * creation and turn start to include adopted wakes while preserving inherited session history.
 */
function piUncapturedForkEntry(
  listing: PiSessionListing,
  boundary: Extract<PiForkBoundary, { type: "uncaptured" }>,
  providerThreadCreatedAt: DateTime.Utc,
): string | undefined {
  const { startedAt, completedAt } = boundary.turn;
  if (startedAt === null) return undefined;
  const from =
    boundary.target === null
      ? Math.min(DateTime.toEpochMillis(providerThreadCreatedAt), DateTime.toEpochMillis(startedAt))
      : DateTime.toEpochMillis(boundary.target.completedAt ?? startedAt);
  const to = completedAt === null ? Infinity : DateTime.toEpochMillis(completedAt);
  const targetRef = boundary.target?.nativeTurnRef;
  const stopAt = targetRef?.strength === "strong" ? targetRef.nativeId : null;
  if (stopAt !== null && !listing.entries.has(stopAt)) return undefined;
  const walk = walkPiBranch(listing.entries, listing.leafId, stopAt);
  if (walk === null || !walk.reachedStop) return undefined;
  let earliest: string | undefined;
  for (const id of walk.userEntryIds) {
    const timestamp = listing.entries.get(id)?.timestamp;
    if (timestamp == null) return undefined;
    if (timestamp >= from && timestamp <= to) earliest = id;
  }
  return earliest;
}

/** Pi's note when a subagent starts a session under its given id: startup chatter, never a failure. */
const PI_NEW_SESSION_NOTICE =
  /^Warning: No project session found with id '[^'\n]*'; creating a new session with that id\.\n?/gm;

/**
 * Human-readable output for one subagent-extension task result: the last
 * assistant text from its transcript, or the error/stderr once it failed.
 * Step Code's extension reports `exitCode: -1` while a task still runs, so an
 * exit code counts only after the task finished.
 */
function piSubagentOutput(result: unknown, finished: boolean): string {
  const stopReason = recordString(result, "stopReason");
  const failed =
    finished &&
    ((recordNumber(result, "exitCode") ?? 0) !== 0 ||
      stopReason === "error" ||
      stopReason === "aborted");
  if (failed) {
    // Falsy fallback, not `??`: an empty `errorMessage` must not suppress a
    // non-empty `stderr`, which is often the only description of the failure.
    const failure =
      recordString(result, "errorMessage") ||
      recordString(result, "stderr")?.replace(PI_NEW_SESSION_NOTICE, "").trim();
    if (failure !== undefined && failure.length > 0) return failure;
  }
  const messages = recordField(result, "messages");
  for (const message of Array.isArray(messages) ? messages.toReversed() : []) {
    if (recordString(message, "role") !== "assistant") continue;
    const text = contentText(recordField(message, "content"));
    if (text.length > 0) return text;
  }
  // Step Code (0.3) leaves `messages` empty.
  return recordString(result, "activeText") ?? "";
}

function piThreadSnapshot(
  providerThread: OrchestrationV2ProviderThread,
): ProviderAdapter.ProviderAdapterV2ThreadSnapshot {
  return { providerThread, messages: [], runtimeRequests: [] };
}

function piQuestion(
  questionId: string,
  method: "select" | "input" | "editor",
  title: string,
  event: PiRpcRecord,
): OrchestrationV2UserInputQuestion {
  const options =
    method === "select" && Array.isArray(event["options"])
      ? event["options"]
          .filter((option): option is string => typeof option === "string")
          .map((option) => {
            const label = option.trim() || "Empty value";
            return { label, description: label, value: option };
          })
      : method === "editor"
        ? []
        : [
            {
              label: "Submit empty value",
              description: "Send an empty string to the extension.",
              value: "",
            },
          ];
  const detail = [recordString(event, "message"), recordString(event, "placeholder")].find(
    (text) => text !== undefined && text.trim().length > 0,
  );
  return {
    id: questionId,
    header: detail && title.trim() && detail.trim() !== title.trim() ? title : "Question",
    question: detail ?? (title.trim() ? title : "Enter a value."),
    ...(method === "editor" ? { initialAnswer: recordString(event, "prefill") ?? "" } : {}),
    options,
  };
}

/** The extension normalizes line terminators in each question field before building the dialog. */
const rpivField = (input: unknown, key: string) =>
  recordString(input, key)?.replace(/\r\n/g, "\n").replace(/\r/g, "");

const rpivOptionLine = (option: unknown, index: number) =>
  `${index + 1}. ${rpivField(option, "label")} — ${rpivField(option, "description")}`;

/** The extension folds option previews into the select title, the only place clients show them. */
const rpivPreviewBlock = (options: ReadonlyArray<unknown>) => {
  const blocks = options.flatMap((option, index) => {
    const preview = rpivField(option, "preview");
    return preview
      ? [`--- ${index + 1}. ${rpivField(option, "label")} preview ---\n${preview.slice(0, 600)}`]
      : [];
  });
  return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
};

/** Mirrors the extension's `prepareQuestionArguments`: some models JSON-encode nested args. */
const rpivDecoded = (value: unknown, isShape: (parsed: unknown) => boolean) => {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return isShape(parsed) ? parsed : value;
  } catch {
    return value;
  }
};

/**
 * @juicesharp/rpiv-ask-user-question asks a single-select question over RPC as a select of
 * "N. label — description" lines plus a trailing "Type something." entry. Rebuild the question
 * from the tool call's arguments; each option answers with its original line, which the extension
 * maps back to that option.
 */
function piAskUserSingleSelectQuestion(
  questionId: string,
  title: string,
  event: PiRpcRecord,
  toolArgs: ReadonlyMap<string, unknown>,
):
  | { question: OrchestrationV2UserInputQuestion; customAnswerRoute: PiCustomAnswerRoute }
  | undefined {
  const lines = event["options"];
  if (!Array.isArray(lines) || lines.length < 2) return undefined;
  const sentinel = lines.at(-1);
  if (typeof sentinel !== "string") return undefined;
  for (const args of toolArgs.values()) {
    const questions = rpivDecoded(recordField(args, "questions"), Array.isArray);
    if (!Array.isArray(questions)) continue;
    for (const entry of questions) {
      const question = rpivDecoded(entry, Predicate.isObject);
      const text = rpivField(question, "question");
      const header = rpivField(question, "header");
      if (recordField(question, "multiSelect") === true || !text?.trim()) continue;
      const prefix = header ? `[${header}] ` : "";
      if (!title.startsWith(`${prefix}${text}`)) continue;
      const encodedOptions = rpivDecoded(recordField(question, "options"), Array.isArray);
      if (!Array.isArray(encodedOptions) || encodedOptions.length !== lines.length - 1) continue;
      const options = encodedOptions.map((option) => rpivDecoded(option, Predicate.isObject));
      const body = `${text}${rpivPreviewBlock(options)}`;
      if (title !== `${prefix}${body}`) continue;
      if (!options.every((option, index) => lines[index] === rpivOptionLine(option, index))) {
        continue;
      }
      const optionLines = lines.slice(0, -1);
      return {
        question: {
          id: questionId,
          header: header?.trim() || "Question",
          question: body.trim(),
          options: options.map((option, index) => {
            const label = rpivField(option, "label")?.trim() || `Option ${index + 1}`;
            return {
              label,
              description: rpivField(option, "description")?.trim() || label,
              value: rpivOptionLine(option, index),
            };
          }),
        },
        // The follow-up repeats the option lines; only its trailing instruction is localized.
        customAnswerRoute: {
          optionLines,
          sentinel,
          followUpTitlePrefix: `${prefix}${text}\n\n${optionLines.join("\n")}\n\n`,
        },
      };
    }
  }
  return undefined;
}

function piUiResponse(
  pending: PendingPiPrompt,
  decision: ProviderApprovalDecision | undefined,
  answers: Record<string, unknown> | undefined,
): PiRpcRecord {
  if (pending.method === "confirm") {
    if (decision === "accept" || decision === "acceptForSession") return { confirmed: true };
    if (decision === "decline") return { confirmed: false };
    return { cancelled: true };
  }
  const answer = answers?.[pending.questionId];
  // An empty string is a valid dialog value per the RPC spec (the extension
  // receives ""), distinct from cancelling (the extension receives undefined).
  if (typeof answer === "string") return { value: answer };
  return { cancelled: true };
}

// ── driver ────────────────────────────────────────────────────

export type PiAdapterV2DriverEnv =
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export function makePiAdapterDriver(
  flavor: PiFlavor,
  configSchema: typeof PiSettings,
): ProviderAdapterDriver<PiSettings, PiAdapterV2DriverEnv> {
  return {
    driverKind: flavor.kind,
    configSchema,
    defaultConfig: (): PiSettings => Schema.decodeSync(configSchema)({}),
    create: Effect.fn("PiAdapterV2Driver.create")(
      function* (input: ProviderAdapterDriverCreateInput<PiSettings>) {
        const hostEnvironment = yield* HostProcess.Environment;
        const continuationRequests =
          yield* ProviderContinuationRequests.ProviderContinuationRequests;
        return yield* makePiAdapterV2({
          instanceId: input.instanceId,
          flavor,
          settings: { ...input.config, enabled: input.enabled },
          environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
          continuationRequests,
        });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterDriverCreateError({
                driver: flavor.kind,
                instanceId: input.instanceId,
                detail: `Failed to create ${flavor.label} adapter.`,
                cause,
              }),
          ),
        ),
    ),
  };
}

export const PiAdapterV2Driver = makePiAdapterDriver(PI_FLAVOR, PiSettings);
