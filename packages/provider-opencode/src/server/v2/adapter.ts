/**
 * The OpenCode 2 runtime behind the `opencode` driver. It talks to the
 * instance's `opencode serve` process through the HTTP client and reads that
 * server's `/api/event` stream, routed here by session id.
 *
 * A turn is one `session.prompt` (or `session.command`, or `session.compact`
 * for `/compact`); the session's next `session.execution.*` terminal ends it.
 * A steer is another prompt with `delivery: "steer"`, which OpenCode reads at
 * the running execution's next step boundary, so it ends with the turn it
 * joined. Fork and rollback cut the native history before the user message a
 * turn prompted with (its `nativeTurnRef`). Each runtime mode is a set of
 * session permission rules, plan mode is also OpenCode's `plan` agent
 * (switched before the prompt like the model), and OpenCode's permission asks
 * and question forms become runtime requests on the asking session's thread, a
 * subagent's on its parent's.
 *
 * A `subagent` call runs in a child session shown as a subagent thread. A
 * background one outlives its turn; when it ends, OpenCode starts a parent
 * execution T3 did not ask for, which waits here for the continuation turn T3
 * opens for it.
 *
 * @module orchestration-v2/Adapters/OpenCode2AdapterV2
 */

import {
  AbsolutePath,
  Agent,
  Form,
  Location,
  Model,
  Permission,
  Provider,
  Session,
  SessionMessage,
  Skill,
  type OpenCodeEvent,
} from "@opencode/client/effect";
import { Mcp } from "@opencode/schema/mcp";
import type { Plugin } from "@opencode/schema/plugin";
import { Rpc } from "@opencode/schema/rpc";
import {
  isOrchestrationV2WorkActive,
  type ChatAttachment,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type MessageId,
  type ModelSelection,
  type ProviderApprovalDecision,
  mcpServerVariableRecord,
  type ProviderInstanceId,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Duration from "effect/Duration";
import * as P from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as PromptImages from "./promptImages.ts";
import {
  makeOpenCodeGeneration,
  meterOpenCodeEvent,
  type OpenCodeGeneration,
} from "./generation.ts";
import { generationSnapshot } from "@t3tools/shared/generationRate";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { mcpFailureNotice } from "@t3tools/provider-core/server/mcpFailureNotice";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  SubagentsEnabled,
  currentAgentBehavior,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  thinkingLevelCandidates,
  thinkingFallbackNotice,
  getModelSelectionStringOptionValue,
  modelSelectionsEqual,
} from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";

import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { openCode2ProviderFailure } from "../failure.ts";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { OPENCODE_PROVIDER, openCodePermissionRequestKind } from "../adapter.ts";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import {
  openCodeCodeModeToolCalls,
  type OpenCodeToolFile,
  openCodeToolTurnItem,
} from "../toolItems.ts";

const OpenCode2ProviderCapabilities = {
  sessions: {
    // One server serves every location, so one session runtime owns them all.
    supportsMultipleProviderThreadsPerSession: true,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    // A mode change rewrites the session's rules when its next turn resumes it.
    supportsRuntimeModeSwitchInSession: true,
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
    supportsSteeringByInterruptRestart: true,
    // T3 holds queued messages and starts each as its own turn once the one
    // before it ends, so OpenCode's own `queue` delivery is never used.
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
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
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
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  // OpenCode enforces each runtime mode through the session's permission rules.
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;

// OpenCode's opencode.btw client plugin appends these instructions as a user
// message. Keeping the session's system prompt and tool definitions intact is
// what lets session.generate reuse the main conversation's cached prefix.
const SIDE_QUESTION_INSTRUCTIONS = [
  "The user is asking a quick side question about the conversation so far.",
  "Answer directly and concisely in markdown from what you already know.",
  "Do not call any tools and do not take any actions.",
].join(" ");

type EventOf<T extends OpenCodeEvent["type"]> = Extract<OpenCodeEvent, { readonly type: T }>;
type Tokens = EventOf<"session.step.ended">["data"]["tokens"];

/** What a turn reports against: a run's own turn, or a subagent session's runless one. */
interface TurnOwner {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: OrchestrationV2AppThread["id"];
  readonly runId: RunId | null;
  readonly runOrdinal: number;
  readonly rootNodeId: ProviderAdapter.ProviderAdapterV2TurnInput["rootNodeId"];
  readonly modelSelection: ModelSelection;
  /** Where the turn runs: a subagent runs in its parent turn's directory. */
  readonly runtimePolicy: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "cwd">;
  readonly readLatestProviderTurnOrdinal?:
    | ProviderAdapter.ProviderAdapterV2TurnInput["readLatestProviderTurnOrdinal"]
    | undefined;
}

/** The model answering again, after which a retry counts as recovered. */
const MODEL_ANSWER_EVENTS: ReadonlySet<string> = new Set([
  "session.text.started",
  "session.reasoning.started",
  "session.tool.input.started",
  "session.step.ended",
]);

interface SteerInTurn {
  /** Set when the prompt goes out, after skills and images have been read. */
  server?: OpenCode2Client.OpenCode2Api["client"];
  readonly sent: Pick<ProviderAdapter.ProviderAdapterV2SteerInput, "threadId" | "runId"> & {
    readonly messageId: MessageId;
  };
  waiting: boolean;
}

interface ActiveTurn {
  /** The owner lends the same API client until it replaces the process. */
  server: OpenCode2Client.OpenCode2Api["client"];
  readonly input: TurnOwner;
  providerTurn: OrchestrationV2ProviderTurn;
  /** Last completed assistant text, which OpenCode quotes in the parent report. */
  answer: string | undefined;
  /** Open text and reasoning blocks, keyed `<assistantMessageID>:<kind>:<ordinal>`. */
  readonly texts: Map<string, OpenBlock>;
  /** The text of each finished block. A retry during a gap can put another one in its place. */
  readonly completedBlocks: Map<string, string>;
  /** Messages confirmed by history to have finished streaming before the new stream caught up. */
  recoveredStreams?: Set<string>;
  /** Tool inputs still being written, by call id and the assistant message writing them. */
  readonly pendingInputs: Map<string, { readonly id: string; readonly assistantMessageID: string }>;
  readonly tools: Map<
    string,
    {
      readonly id: string;
      readonly name: string;
      readonly startedAt: DateTime.Utc;
      input: Record<string, unknown>;
      open: boolean;
    }
  >;
  readonly ordinals: Map<string, number>;
  nextOrdinal: number;
  /** Input includes cache reads and writes, as 1.x reports it; the parts are also kept apart. */
  readonly usage: {
    input: number;
    cached: number;
    cacheWrite: number;
    output: number;
    reasoning: number;
  };
  /** The assistant messages whose tokens are in `usage`, one per step, and where those came from. */
  readonly steps: Map<string, "event" | "history">;
  lastStep: Tokens | undefined;
  /** Output speed of this turn's steps (see generation.ts). */
  readonly generation: OpenCodeGeneration;
  /**
   * The history item this turn's execution follows, for a turn with no prompt
   * id of T3's: the session's newest item before a `/name` command (null when
   * the history was empty), since `session.command` takes no id and answers
   * without one; the report a continuation turn's execution answers; or, on a
   * subagent's session, the first item queued for its turn. A reconnect
   * backfills that turn from everything after this. Other turns backfill from
   * their own prompt's id (`nativeTurnRef`).
   */
  before: string | null | undefined;
  /** The API retry OpenCode is on, until the model answers or the turn ends. */
  retry:
    | {
        readonly failure: OrchestrationV2ProviderFailure;
        readonly retry: OrchestrationV2ProviderRetry;
        readonly startedAt: DateTime.Utc;
      }
    | undefined;
  /** The compaction running in this turn, `/compact` or OpenCode's own when the context fills. */
  compaction: { readonly nativeId: string; readonly startedAt: DateTime.Utc } | undefined;
  compactions: number;
  interrupted: boolean;
  interruptAttempts: number;
  interruptConfirmed: boolean;
  /** Counts every Stop, also one that found nothing running and is taken out of `interruptAttempts`. */
  stopRequests: number;
  /** A user Stop covers launches right up to the end of this turn. */
  stopBackgroundOnEnd?: boolean;
  /**
   * Set until the turn's prompt, command or compaction is sent. A Stop before
   * then has nothing on the server to stop, so it ends the turn here and the
   * request is never sent.
   */
  unsent: boolean;
  /**
   * Steers sent into this turn that OpenCode has not delivered yet, by inbox
   * id, and the turn's own prompt when it joined an execution already running. Each one wakes the session, so an execution that ends before reading
   * one is followed by another that does, and the turn spans both. `waiting`
   * once the chat shows it as unread.
   */
  readonly steers: Map<string, SteerInTurn>;
  /** This turn's steers OpenCode delivered or cancelled: a retried one is not sent again. */
  readonly settledInbox: Set<string>;
  readonly recoveredCodeModeWrappers: Set<string>;
  /** How the last execution ended, while the turn waits for the one that delivers its steers. */
  heldEnd: TurnTerminal | undefined;
  /**
   * Set on a turn started after a timed-out Stop's run left the server: that
   * run's tail can still be on the stream, and everything before this turn's
   * own `session.execution.started` belongs to it.
   */
  awaitingStart: boolean;
  /**
   * Prefixes a subagent session's tool ids in native item ids: the model
   * names tool calls, so a child's could repeat its parent's.
   */
  readonly scope: string;
  /** Set once the turn calls `subagent`: its usage then leaves out the subagents'. */
  usedSubagents: boolean;
}

/** A `subagent` tool call. A background one outlives the turn that made it. */
interface SubagentCall {
  readonly toolId: string;
  readonly nativeId: string;
  readonly nativeRef: string;
  /** The calling session and the turn whose item the call is. */
  readonly state: ThreadState;
  readonly turn: ActiveTurn;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  prompt: string;
  title: string | null;
  agent: string | undefined;
  model: string | null;
  /** The tool returned while the subagent runs on; the report OpenCode gives its parent settles it. */
  background: boolean;
  /** The user pressed Stop while this call was open. */
  stopped: boolean;
  /** A running child takes new calls as steers and answers them with the same report. */
  run: number | undefined;
  answer: string | undefined;
  child: ThreadState | undefined;
  status: OrchestrationV2Subagent["status"];
  result: string | null;
  completedAt: DateTime.Utc | null;
}

/**
 * An execution OpenCode ran on a thread's session without T3 asking: the
 * parent's answer once a background subagent ended. Its events are held until
 * the continuation turn T3 opens for it takes them.
 */
interface Wake {
  /** The message its continuation run starts from, which names the wake in that turn's input. */
  readonly messageId: MessageId | undefined;
  readonly events: Array<OpenCode2Client.OpenCode2StreamEvent>;
  running: boolean;
  /** The background subagents whose end it answers, as its turn's notification names them. */
  readonly reports: Array<BackgroundWorkReport>;
  /** What OpenCode told the model, the continuation's prompt text. */
  readonly detail: string | null;
  /** Stopped, or taken by a user turn: the continuation it asked for is not needed. */
  dropped: boolean;
  /** The last report it delivered (inbox ids are history ids): its execution follows it. */
  readonly after: string | undefined;
  /** The first report it delivered, where fork and rollback cut before its turn. */
  readonly first: string | undefined;
  /**
   * Subagent sessions OpenCode announced while it was held: their calls are
   * in its events, so only its replay names them.
   */
  readonly children: Set<string>;
}

interface OpenBlock {
  readonly block: { readonly assistantMessageID: string; readonly ordinal: number };
  readonly kind: "text" | "reasoning";
  readonly startedAt: DateTime.Utc;
  text: string;
}

interface ThreadState {
  /** A resume can fail before the first read, or repeat while it is in flight. */
  goalRead?: "needed" | "reading" | "reported";
  readonly sessionId: string;
  providerThread: OrchestrationV2ProviderThread;
  active: ActiveTurn | undefined;
  /** What the native session runs now, so a changed selection is switched before prompting. */
  model: ModelRef | undefined;
  /**
   * Set when a turn ended here while OpenCode may still be running it: a Stop
   * that timed out, a prompt whose request failed without a clear answer, or a
   * request SSHCode could not answer. Execution events carry only the session id,
   * so the next execution end belongs to that run; it clears this and ends no turn.
   */
  unsettled: boolean;
  /**
   * Whether the run `unsettled` waits on had started when it was marked. A
   * prompt whose request failed may start its run late; that start is the
   * run's own, and only a start after it means its end was lost.
   */
  unsettledStarted: boolean;
  executionStarts: number;
  /** The session's location, where its agents' path rules are read. */
  directory: string;
  /**
   * The agent the session runs (`build`, or `plan` in plan mode); its own path
   * rules stay in force, and a changed mode switches it before prompting.
   */
  agent: string;
  /** The native session's title as T3 last read or wrote it. */
  title: string | undefined;
  /** The native session's rules as T3 last read or wrote them, and the policy they are for. */
  rules: ReadonlyArray<Rule> | undefined;
  policy: RulesPolicy;
  /** "Allow … this session" answers, kept in the session's rules while T3 has it open. */
  readonly grants: Array<Rule>;
  /** Leftover subagent rows whose end is already being asked for. */
  readonly leftovers: Set<string>;
  /** The session's `subagent` calls still running, by tool call id. */
  readonly calls: Map<string, SubagentCall>;
  /**
   * Set on a subagent's session: the call that runs it and the thread it
   * shows in. Each of its executions is a runless turn there.
   */
  subagent:
    | {
        call: SubagentCall;
        readonly appThread: OrchestrationV2AppThread;
        turns: number;
        /** The prompt its next execution answers, shown as that turn's user message. */
        prompt: string | undefined;
        /**
         * The first item queued for the session since its last turn began (its
         * prompt, or a report it answers): where the next turn's history
         * begins, which a reconnect reads back.
         */
        queued: string | undefined;
      }
    | undefined;
  /** Executions OpenCode started on its own, oldest first, each waiting for its turn. */
  readonly wakes: Array<Wake>;
  /**
   * Background reports OpenCode queued for this session and has
   * not delivered yet, by inbox id. The wake that delivers them names them.
   */
  readonly reports: Map<
    string,
    {
      readonly inboxId: string;
      readonly sourceId: string;
      readonly report: BackgroundWorkReport;
      readonly text: string;
    }
  >;
  /**
   * Background subagent sessions T3 stopped. OpenCode wakes the parent to
   * report them; a wake that reports only these is stopped as well.
   */
  readonly stoppedChildren: Set<string>;
  /**
   * Steers a turn ended without (a Stop, a failure). They stay in OpenCode's
   * inbox, where the next prompt would deliver them first, so it cancels them.
   */
  readonly strandedSteers: Set<string>;
  /** T3's MCP server as registered for this thread, and the instructions entry sent with it. */
  mcp:
    | {
        readonly name: string;
        readonly directory: string;
        readonly credential: string;
        added?: boolean;
        /** OpenCode said that its status changed since it was last seen connected. */
        statusChanged?: boolean;
      }
    | undefined;
  /** The user's MCP servers OpenCode may hold for this thread, kept until a removal succeeds. */
  userMcp: Array<{ readonly name: string; readonly directory: string; readonly server: string }>;
  /** Why one of those gave no tools, by registered name, until it connects, or why a plugin did not load. */
  startProblems: Map<string, { readonly message: string; shown: boolean }>;
  instructions: string | undefined;
  childInstructions: { value: string; sent: Set<string> } | undefined;
}

/** OpenCode's error is a whole stack; its first line says what is wrong with the plugin. */
function pluginFailureNotice(
  plugin: Plugin.Info,
  failure: Extract<Plugin.Info["state"], { readonly status: "failed" }>,
): string {
  const name =
    plugin.source.type === "local"
      ? plugin.source.path.split(/[\\/]/).at(-1)
      : plugin.source.type === "package"
        ? plugin.source.target
        : plugin.id;
  // It keeps the reason of a crash while loading to its log.
  if (failure.error === "Plugin failed to load" && failure.ref !== undefined)
    return `The OpenCode plugin “${name}” did not load. OpenCode’s log has the reason under ${failure.ref}.`;
  const reason = failure.error
    .split("\n", 1)[0]!
    .replace(/^[\w.]*Error: /, "")
    .slice(0, 300);
  return `The OpenCode plugin “${name}” did not load: ${reason}`;
}

type TurnTerminal =
  | { readonly status: "completed" | "interrupted" }
  | { readonly status: "failed"; readonly failure: ReturnType<typeof makeProviderFailure> };

type Rule = Permission.Rule;
type RulesPolicy = Pick<
  ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  "runtimeMode" | "interactionMode"
>;
type NativeForm = EventOf<"form.created">["data"]["form"];

/** A permission ask or question form shown to the user and not answered yet. */
interface PendingRequest {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
  readonly node: OrchestrationV2ExecutionNode;
  /** The thread the request is shown on: the asking session's, or its parent's. */
  readonly state: ThreadState;
  readonly turn: ActiveTurn;
  /** The session that asked: the thread's own, or one of its subagents'. */
  readonly sessionId: string;
  /** Set once T3 sends its answer; the orchestrator has already recorded it. */
  answering: boolean;
  readonly native:
    | {
        readonly type: "permission";
        readonly id: string;
        readonly action: string;
        readonly resources: ReadonlyArray<string>;
        readonly save: ReadonlyArray<string>;
      }
    | { readonly type: "form"; readonly id: string; readonly form: NativeForm };
}

const rule = (action: string, effect: Rule["effect"]): Rule => ({ action, resource: "*", effect });

/**
 * A session's permission rules. OpenCode checks the agent's rules and then
 * these, and the last rule that matches decides, so these override the
 * agent's. `paths` are the agent's own allows for its directories (saved tool
 * output, the plan agent's plan directory), which the blanket rules here would
 * otherwise override; `grants` are "Always allow this session" answers.
 */
/**
 * T3's MCP server is registered per directory, not per session, so each thread
 * gets its own `t3-code-<thread>` entry with its own credential. OpenCode names
 * an MCP tool's permission `<server>_<tool>` (non-alphanumerics become `_`).
 * OpenCode skips every tool of a server whose name is over 64 characters (its
 * tool namespace limit), and its router rejects adding one over 100, so a
 * thread id that does not fit is replaced by a digest of it.
 */
export const t3McpServerName = Effect.fn("t3McpServerName")(function* (threadId: string) {
  const name = `t3-code-${threadId.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`;
  if (name.length <= 64) return name;
  const crypto = yield* Crypto.Crypto;
  const digest = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3-code-${Hex.encode(digest).slice(0, 16)}`;
});

/**
 * The tool index for Code Mode. OpenCode's search ranks a bare tool name below a similar one
 * for eight of 55 tools (`t3_thread_list` finds `t3_pending_request_list`); the full path always
 * comes first, and it is also what the agent has to call.
 */
export const openCodeMcpDiscoveryInstructions = (serverName: string, catalog: string) =>
  `Available t3-code MCP tools. Find a deferred tool's definition with Code Mode search({query: "${serverName}.<name>", limit: 1}).\n${catalog}`;

/**
 * The rules that keep T3's MCP servers to their own thread, after the mode's:
 * the last matching rule wins, so every thread's SSHCode server is denied and then
 * this thread's own is allowed again, in every mode. A subagent's session
 * inherits the thread's.
 */
const userMcpServerPrefix = Effect.fn("userMcpServerPrefix")(function* (threadId: string) {
  const crypto = yield* Crypto.Crypto;
  const digest = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3u-${Hex.encode(digest).slice(0, 8)}`;
});

/**
 * The rules that keep T3's MCP servers to their own thread, after the mode's:
 * the last matching rule wins, so every thread's T3 server is denied and then
 * this thread's own is allowed again, in every mode. A subagent's session
 * inherits the thread's.
 */
const mcpRules = (
  runtimeMode: RulesPolicy["runtimeMode"],
  mcpServerName: string | null,
  userMcpServers: ReadonlyArray<string>,
  staleUserMcpServers: ReadonlyArray<string>,
): ReadonlyArray<Rule> => [
  ...(mcpServerName === null
    ? []
    : [
        { action: "t3-code-*", resource: "*", effect: "deny" as const },
        { action: `${mcpServerName}_*`, resource: "*", effect: "allow" as const },
      ]),
  // Registrations are shared per directory, so another thread's user servers
  // are denied even when this thread has none of its own.
  ...(mcpServerName === null && userMcpServers.length === 0 && staleUserMcpServers.length === 0
    ? []
    : [rule("t3u-*", "deny")]),
  // Only the servers settings give the thread, so one T3 failed to remove stays denied. Names may
  // hold "_", so `docs_*` also matches `docs_wiki`'s tools: the longer pattern goes last and wins.
  ...[
    ...userMcpServers.map((name) =>
      rule(`${name}_*`, runtimeMode === "full-access" || runtimeMode === "auto" ? "allow" : "ask"),
    ),
    ...staleUserMcpServers.map((name) => rule(`${name}_*`, "deny")),
  ].toSorted((left, right) => left.action.length - right.action.length),
];

interface UserToolRules {
  /** Registered names of the thread's MCP servers. */
  readonly mcpServers: ReadonlyArray<string>;
  /** Registered names OpenCode may still hold that settings no longer give the thread. */
  readonly staleMcpServers: ReadonlyArray<string>;
  readonly disabledSkills: ReadonlyArray<string>;
}

const sessionRules = (
  policy: RulesPolicy,
  paths: ReadonlyArray<Rule>,
  grants: ReadonlyArray<Rule>,
  mcpServerName: string | null,
  userTools: UserToolRules,
): ReadonlyArray<Rule> => [
  ...(policy.runtimeMode === "full-access"
    ? [rule("*", "allow")]
    : [
        rule("shell", "ask"),
        rule("edit", policy.runtimeMode === "auto-accept-edits" ? "allow" : "ask"),
        rule("external_directory", "ask"),
      ]),
  ...grants,
  // Plan mode writes only its plan, which `paths` allows again. Shell and read
  // are never denied: the free tier refuses sessions whose rules deny them.
  ...(policy.interactionMode === "plan" ? [rule("edit", "deny")] : []),
  ...paths,
  ...mcpRules(policy.runtimeMode, mcpServerName, userTools.mcpServers, userTools.staleMcpServers),
  // Skills the user switched off follow every allow, including saved grants.
  ...userTools.disabledSkills.map((name): Rule => ({
    action: "skill",
    resource: name,
    effect: "deny",
  })),
  // Settings > Agents Subagents = None turns off OpenCode's native subagent tool too.
  ...(currentAgentBehavior().subagents === "none"
    ? [rule("subagent", "deny"), rule("task", "deny")]
    : []),
];

const sameRules = (left: ReadonlyArray<Rule> | undefined, right: ReadonlyArray<Rule>) =>
  left?.length === right.length &&
  left.every(
    (entry, index) =>
      entry.action === right[index]?.action &&
      entry.resource === right[index]?.resource &&
      entry.effect === right[index]?.effect,
  );

/**
 * Sent with a declined permission. A reject without a message is OpenCode's
 * "stop": it ends the whole execution, which is Cancel.
 */
const DECLINED = "The user declined this request.";
const DISMISSED = "The user dismissed this question. Continue without an answer.";

/**
 * Steered into the session before a decline: a declined shell call reaches the
 * model only as "Unable to execute command", which it retries.
 */
const declinedNote = (action: string, resources: ReadonlyArray<string>) =>
  `The user declined the ${action} request${resources.length === 0 ? "" : ` (${resources.join(", ")})`}. Do not retry it; continue without it or ask the user how to proceed.`;

/** The session-wide choice for a request whose `save` patterns OpenCode would remember. */
const sessionGrantLabel = (action: string, save: ReadonlyArray<string>) =>
  save.every((pattern) => pattern === "*")
    ? `Allow every ${action} request this session`
    : `Allow ${save.join(", ")} this session`;

const text = (value: string | undefined, fallback: string) => value?.trim() || fallback;

/**
 * A form's fields as T3 questions, or why T3 cannot ask them: a link to open,
 * a field shown only for another answer, a hidden field, or a number or yes/no
 * value. OpenCode's question tool only asks text and multi-select fields.
 */
const formQuestions = (
  form: NativeForm,
):
  | { readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion> }
  | { readonly unsupported: string } => {
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  for (const [index, field] of form.fields.entries()) {
    if (field.type === "external") return { unsupported: "a link to open" };
    if (field.type !== "string" && field.type !== "multiselect") {
      return { unsupported: `a ${field.type} value` };
    }
    if (field.hidden === true) return { unsupported: "a hidden field" };
    if ((field.when?.length ?? 0) > 0) return { unsupported: "a field that depends on another" };
    const header = text(field.title, `Question ${index + 1}`);
    const options = (field.options ?? []).map((option) => {
      const label = text(option.label, text(option.value, "Option"));
      return { label, description: text(option.description, label), value: option.value };
    });
    questions.push({
      id: field.key,
      header,
      question: text(field.description, header),
      options,
      multiSelect: field.type === "multiselect",
      allowCustomAnswer: field.custom === true || options.length === 0,
    });
  }
  return { questions };
};

/** T3's answers in OpenCode's shape: a list for a multi-select, text otherwise. */
const formAnswer = (form: NativeForm, answers: Readonly<Record<string, unknown>>) => {
  const answer: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of form.fields) {
    const raw = answers[field.key];
    const options =
      field.type === "string" || field.type === "multiselect" ? (field.options ?? []) : [];
    // A blank string is a skipped field unless the form offers it as an option.
    const values = (Array.isArray(raw) ? raw : [raw]).filter(
      (value): value is string =>
        typeof value === "string" &&
        (value.trim().length > 0 || options.some((option) => option.value === value)),
    );
    if (values.length > 0) {
      answer[field.key] = field.type === "multiselect" ? values : values.join(", ");
    }
  }
  return answer;
};

const approves = (decision: ProviderApprovalDecision) =>
  decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";

/**
 * An answer to a request OpenCode already dropped (its execution ended, or
 * its session is gone): nothing waits on it, so it counts as delivered.
 */
const permissionGone = {
  PermissionNotFoundError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};
const formGone = {
  FormNotFoundError: () => Effect.void,
  FormAlreadySettledError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};

/** The session rules an agent keeps for its own directories, which T3's blanket rules would override. */
const agentPaths = (rules: ReadonlyArray<Rule>) =>
  rules.filter(
    (entry) =>
      entry.effect === "allow" &&
      entry.resource !== "*" &&
      (entry.action === "edit" || entry.action === "external_directory"),
  );

const ref = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: OPENCODE_PROVIDER,
  nativeId,
  strength,
});

const sessionIdOf = (providerThread: OrchestrationV2ProviderThread) => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  return nativeId === undefined || nativeId === null
    ? Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: OPENCODE_PROVIDER,
          detail: `Provider thread ${providerThread.id} has no OpenCode session`,
        }),
      )
    : Effect.succeed(nativeId);
};

const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

const filesOf = (
  content: ReadonlyArray<
    { readonly type: "text" } | ({ readonly type: "file" } & OpenCodeToolFile)
  >,
) => content.flatMap((part) => (part.type === "file" ? [part] : []));

const stringField = (record: Readonly<Record<string, unknown>> | undefined, key: string) => {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
};

/** How a background subagent ended, from the `state` of OpenCode's report to its parent. */
const reportOutcome = (state: string | undefined) =>
  state === "completed"
    ? ("completed" as const)
    : state === "error"
      ? ("failed" as const)
      : state === "cancelled"
        ? ("cancelled" as const)
        : ("unknown" as const);

/**
 * A subagent's answer, without the wrapper OpenCode gives the model: `<subagent …>`, and since
 * 2.6 `<background-result kind="subagent" …>` for one in the background.
 */
const subagentOutput = (text: string) =>
  // The description in it is not escaped, so the tag ends with its line.
  /^<(subagent|background-result)\b(?:[^\n]*>\n|[^>]*>)([\s\S]*?)\n?<\/\1>$/.exec(
    text.trim(),
  )?.[2] ?? text;

const isContinuation = (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
  turnInput.message.createdBy === "agent" && turnInput.message.creationSource === "provider";

/** The native turn id of a continuation turn, which answers a wake and has no prompt. */
const wakeTurnId = (sessionId: string, attemptId: string) => `${sessionId}:wake:${attemptId}`;
const isWakeTurn = (turn: OrchestrationV2ProviderTurn) =>
  turn.nativeTurnRef?.nativeId?.includes(":wake:") === true;

const INTERRUPT_TIMEOUT = "10 seconds";
/** The session instructions entry T3 writes its per-turn system prompt to. */
const INSTRUCTIONS_KEY = "t3-code";
/** A lost event stream is resubscribed this many times, this far apart, before the session breaks. */
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY = "2 seconds";
const RECONCILE_TIMEOUT = "15 seconds";
/** How long a new turn waits for a reconnect in progress. */
const RECONNECT_WAIT = "30 seconds";
/** Reconnecting to an owned server or checking a subagent without its event stream. */
const RECOVERY_BACKOFF = Schedule.exponential(RECONNECT_DELAY).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);
// A live owned server is retried until it answers; these failures repeat however long it waits.
const isPermanentRecoveryError = (error: unknown) => {
  if (Schema.isSchemaError(error)) return true;
  if (
    P.isTagged(error, "UnauthorizedError") ||
    P.isTagged(error, "InvalidRequestError") ||
    P.isTagged(error, "InvalidCursorError")
  ) {
    return true;
  }
  const http = OpenCode2Server.httpFailureOf(error);
  if (http !== undefined) {
    const status = http.response?.status;
    return (
      status !== undefined && status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status)
    );
  }
  // ClientError also wraps an SSE retry request, which clears.
  return (
    P.isTagged(error, "ClientError") &&
    P.hasProperty(error, "cause") &&
    Schema.isSchemaError(error.cause)
  );
};
const OWNED_RECOVERY_RETRY = {
  schedule: RECOVERY_BACKOFF,
  while: (error: unknown) => !isPermanentRecoveryError(error),
};
class OpenCode2ServerExitedError extends Schema.TaggedError<OpenCode2ServerExitedError>()(
  "OpenCode2ServerExitedError",
  {},
) {}
// Retry a transient subscription or snapshot failure on the borrowed process.
// Its exit returns control to the bounded loop that can acquire a replacement.
const whileAlive = <A, E, R>(
  processExit: Effect.Effect<void> | undefined,
  effect: Effect.Effect<A, E, R>,
) =>
  processExit === undefined
    ? effect
    : effect.pipe(
        Effect.retry(OWNED_RECOVERY_RETRY),
        Effect.raceFirst(
          processExit.pipe(Effect.andThen(Effect.fail(new OpenCode2ServerExitedError()))),
        ),
      );

const LOST_BACKGROUND =
  "SSHCode lost its connection to OpenCode while this subagent ran, so its result is not shown.";
/** How long a turn waits on the directory's commands or skills before sending the text as is. */
const INVENTORY_TIMEOUT = "5 seconds";
/**
 * How long a turn waits for OpenCode to connect T3's own MCP server. Without it the turn has no
 * SSHCode tools or rules, and a busy computer takes longer than 5 seconds after a restart.
 */
const T3_MCP_TIMEOUT = "30 seconds";
const MCP_TOOL_RELOAD_SETTLE = "250 millis";
const ACTIVE_CHECK_TIMEOUT = "5 seconds";
/** Answers that mean the server refused a prompt; any other failure may have been accepted. */
const CLEAR_PROMPT_REJECTIONS: ReadonlySet<string> = new Set([
  "InvalidRequestError",
  "ConflictError",
  "UnauthorizedError",
  "CommandNotFoundError",
  "SkillNotFoundError",
]);

export const OPENCODE_2_STILL_STOPPING =
  "OpenCode is still stopping the previous turn. Send the message again in a moment.";
const REQUEST_REPLY_TIMEOUT = "10 seconds";

/** Whether an answer to a paused request reached the server, trying twice. */
const deliver = <E>(answer: Effect.Effect<void, E>) =>
  answer.pipe(
    Effect.retry({ times: 1 }),
    Effect.timeout(REQUEST_REPLY_TIMEOUT),
    Effect.exit,
    Effect.map(Exit.isSuccess),
  );

type ModelRef = ReturnType<typeof Model.Ref.make>;

/**
 * The user message ids T3 prompts under. OpenCode takes a client id (it must
 * start with `msg_`) and answers a repeat of one in the same session with the
 * item it already has, so a retried request never queues a second message,
 * and a turn knows the message fork and rollback cut at before OpenCode
 * answers. The id is unique across the whole server, which refuses it in any
 * other session (409), so it names the session: another T3 database or
 * environment on the same server repeats thread ids and run ordinals, never
 * session ids. It names the message too: a restored T3 database repeats its
 * run ordinals in the same session. A turn keeps its id in `nativeTurnRef`.
 */
const turnPromptId = (
  sessionId: string,
  { attemptId, message }: Pick<ProviderAdapter.ProviderAdapterV2TurnInput, "attemptId" | "message">,
) => SessionMessage.ID.make(`msg_t3_turn_${sessionId}:${attemptId}:${message.messageId}`);
const steerPromptId = (sessionId: string, messageId: string) =>
  SessionMessage.ID.make(`msg_t3_steer_${sessionId}:${messageId}`);

/**
 * The user message a turn prompted with. Turns from before T3 chose prompt ids
 * recorded `<session>:attempt:<id>`, which is no message.
 */
const promptOf = (turn: OrchestrationV2ProviderTurn) => {
  const nativeId = turn.nativeTurnRef?.nativeId;
  return nativeId?.startsWith("msg_") === true ? nativeId : undefined;
};

/**
 * Where fork and rollback cut to keep the session's turns up to `kept` (all of
 * them before the first turn when undefined): before the message that starts
 * the next turn that reached OpenCode, which is in `prompts`. That is a turn's
 * prompt, or for a continuation the report it answers. A turn refused before
 * it prompted is not in the session and is passed over, and so is a
 * continuation that took no report. `null` means nothing follows, so there is
 * no cut; a later turn from before T3 chose prompt ids has no known message,
 * so no cut is safe.
 */
const boundaryAfter = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  kept: OrchestrationV2ProviderTurn | undefined,
  prompts: ReadonlySet<string>,
) => {
  const later = turns
    .filter(
      (turn) =>
        turn.providerThreadId === providerThreadId &&
        (kept === undefined || turn.ordinal > kept.ordinal),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  if (later.some((turn) => promptOf(turn) === undefined && !isWakeTurn(turn))) {
    return Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: OPENCODE_PROVIDER,
        detail:
          "This OpenCode conversation has turns from an earlier SSHCode version, so it can't be cut there.",
      }),
    );
  }
  return Effect.succeed(
    later.map(promptOf).find((messageId) => messageId !== undefined && prompts.has(messageId)) ??
      null,
  );
};

/** OpenCode's `/goal` is a plugin that reports a session's goal on every change. */
const GOAL_CHANGED = "rpc.opencode.goal.changed";
const goalRpc = Rpc.define({
  id: "opencode.goal",
  methods: {
    get: {
      input: Schema.Struct({ sessionID: Schema.String }),
      output: Schema.Unknown,
    },
  },
  events: {},
});

const decodeGoal = Schema.decodeUnknownOption(
  Schema.Struct({
    objective: Schema.String,
    status: Schema.Literals(["active", "paused", "complete"]),
    reason: Schema.optional(Schema.String),
    rounds: Schema.optional(Schema.Number),
  }),
);

/** Null once the goal is cleared, undefined for one this build cannot read. */
const goalOf = (reported: unknown): OrchestrationV2ProviderGoal | null | undefined => {
  if (reported === null) return null;
  const goal = Option.getOrUndefined(decodeGoal(reported));
  const objective = goal?.objective.trim();
  if (goal === undefined || !objective) return undefined;
  const checks = Math.max(0, Math.trunc(goal.rounds ?? 0));
  return {
    objective,
    status: goal.status,
    ...(checks === 0 ? {} : { checks }),
    ...(goal.reason === undefined ? {} : { lastCheck: goal.reason }),
  };
};

/** What `/goal` answers without starting work comes as an error, though nothing went wrong. */
const goalAnswer = (error: unknown): string | undefined => {
  if (!P.isTagged(error, "CommandExecutionError")) return undefined;
  if (!P.hasProperty(error, "message") || !P.isString(error.message)) return undefined;
  if (!P.hasProperty(error, "command") || error.command !== "goal") return undefined;
  const { message } = error;
  if (message === "No active goal to pause." || message === "No goal is set.") return message;
  const [, state] = /^(?:(Goal \w+: [\s\S]*)\n)?Usage: \/goal .*$/u.exec(message) ?? [undefined];
  if (state !== undefined) return state;
  return message.startsWith("Usage: /goal ")
    ? "No goal is set. Send /goal followed by what “done” means."
    : undefined;
};

// Errors already in the adapter channel keep their tag; only lower-level ones are wrapped.
const isProviderAdapterError = Schema.is(ProviderAdapter.ProviderAdapterV2Error);

/**
 * The model OpenCode should run for a `provider/model` slug and its reasoning
 * variant, or undefined for any other slug: sending none would run OpenCode's
 * default while T3 records the requested model.
 */
const modelRef = (selection: ProviderAdapter.ProviderAdapterV2TurnInput["modelSelection"]) => {
  const parsed = OpenCodeRuntime.parseOpenCodeModelSlug(selection.model);
  if (parsed === null) return undefined;
  const variant = getModelSelectionStringOptionValue(selection, "variant");
  return Model.Ref.make({
    providerID: Provider.ID.make(parsed.providerID),
    id: Model.ID.make(parsed.modelID),
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  });
};
const malformedModel = (model: string) =>
  `OpenCode model '${model}' has no provider in its name. Pick another model`;
const sameModel = (left: ModelRef, right: ModelRef | undefined) =>
  left.providerID === right?.providerID &&
  left.id === right?.id &&
  (left.variant ?? "default") === (right?.variant ?? "default");

/** OpenCode's own agents for T3's interaction modes; plan mode is its read-only `plan` agent. */
const agentFor = (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
  input.runtimePolicy.interactionMode === "plan" ? "plan" : "build";

/** `/name args` naming one of the workspace's commands, which OpenCode expands itself. */
const commandOf = (text: string) => {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match === null ? undefined : { name: match[1]!, text: match[2] ?? "" };
};

/**
 * The turn's own tokens: steps add up, and the last step's input is the live
 * context size. A subagent's tokens are its own session's, never these.
 */
const turnTokenUsage = (turn: ActiveTurn, status: OrchestrationV2ProviderTurn["status"]) =>
  turn.steps.size === 0
    ? {
        usageScope: "main_agent" as const,
        usageStatus: "unavailable" as const,
        hasSubagents: turn.usedSubagents,
      }
    : {
        usageScope: "main_agent" as const,
        usageStatus: status === "completed" ? ("complete" as const) : ("partial" as const),
        inputTokens: turn.usage.input,
        cachedInputTokens: turn.usage.cached,
        cacheCreationTokens: turn.usage.cacheWrite,
        outputTokens: turn.usage.output,
        reasoningTokens: turn.usage.reasoning,
        hasSubagents: turn.usedSubagents,
      };

/**
 * The adapter for one provider instance. It talks to the instance's
 * {@link OpenCode2Server.OpenCode2Server}, which the driver builds from the instance's settings.
 */
const stepTokenUsage = (step: Tokens, maxTokens: number | undefined, updatedAt: DateTime.Utc) => ({
  usedTokens: step.input + step.cache.read + step.cache.write + step.output,
  maxTokens: maxTokens ?? null,
  inputTokens: step.input + step.cache.read + step.cache.write,
  cachedInputTokens: step.cache.read,
  outputTokens: step.output,
  reasoningOutputTokens: step.reasoning,
  updatedAt: DateTime.formatIso(updatedAt),
});

export const make = Effect.fn("OpenCode2Adapter.make")(function* (instanceId: ProviderInstanceId) {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const crypto = yield* Crypto.Crypto;
  const driver = OPENCODE_PROVIDER;
  const mcpServerNameFor = (threadId: string) =>
    t3McpServerName(threadId).pipe(Effect.provideService(Crypto.Crypto, crypto));
  const userMcpPrefixFor = (threadId: string) =>
    userMcpServerPrefix(threadId).pipe(Effect.provideService(Crypto.Crypto, crypto));

  /**
   * Lends the instance's server to a session until its scope closes. A spawned
   * server that died is started again on the next borrow.
   */
  const borrow = Effect.gen(function* () {
    const lent = yield* Deferred.make<
      OpenCode2Server.OpenCode2Connection,
      OpenCodeRuntime.OpenCodeRuntimeError
    >();
    yield* server
      .withConnection((connection) =>
        Deferred.succeed(lent, connection).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(
        Effect.catch((error) => Deferred.fail(lent, error)),
        Effect.forkScoped,
      );
    return yield* Deferred.await(lent);
  });

  const openSession = Effect.fn("OpenCode2Adapter.openSession")(function* (
    input: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
    initial: {
      readonly connection: OpenCode2Server.OpenCode2Connection;
      readonly scope: Scope.Closeable;
    },
  ) {
    let connection = initial.connection;
    // Replaced when the session reconnects to a restarted server.
    let client = connection.client;
    const sessionScope = yield* Effect.scope;
    const platform = yield* HostProcess.Platform;
    const directoryKey = (directory: string) => {
      const normalized =
        platform === "win32" ? directory.replaceAll("\\", "/").toLowerCase() : directory;
      const trimmed = normalized.replace(/\/+$/, "");
      return trimmed.length === 0 ? "/" : trimmed;
    };
    // Context windows by directory, then `provider/model`: a project's own
    // OpenCode config can change a model's limits, and this one runtime serves
    // the instance's threads in every directory.
    const contextWindows = new Map<string, Map<string, number>>();
    /** A thread without a worktree runs where T3 does, as its session is created. */
    const directoryOf = (cwd: string | null | undefined) => cwd ?? host.paths.cwd;
    const windowOf = (cwd: string | null | undefined, model: string) =>
      contextWindows.get(directoryKey(directoryOf(cwd)))?.get(model);
    // Each listed model's variants, read with its context window. OpenCode fails a
    // whole turn on a variant the model lacks ("Variant unavailable"), and a pick can
    // carry one over from another model. Resolve against this directory before switching.
    const modelVariants = new Map<string, Map<string, ReadonlySet<string>>>();
    const reportedVariantNotices = new WeakMap<ThreadState, Set<string>>();
    const withListedVariant = (model: ModelRef, cwd: string | null | undefined): ModelRef => {
      if (model.variant === undefined) return model;
      const listed = modelVariants
        .get(directoryKey(directoryOf(cwd)))
        ?.get(`${model.providerID}/${model.id}`);
      if (listed === undefined || listed.has(model.variant)) return model;
      const variant = thinkingLevelCandidates(model.variant, [...listed])[0];
      return Model.Ref.make({
        providerID: model.providerID,
        id: model.id,
        ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
      });
    };
    const now = yield* DateTime.now;
    let session: OrchestrationV2ProviderSession = {
      id: input.providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.runtimePolicy.cwd ?? host.paths.cwd,
      model: input.modelSelection.model,
      capabilities: OpenCode2ProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const modelDirectories = new Map<string, string>([[directoryKey(session.cwd), session.cwd]]);
    const modelRefreshes = new Map<string, Deferred.Deferred<void>>();
    const modelStale = new Set<string>();
    const runModelRefresh = Effect.fnUntraced(function* (
      key: string,
      directory: string,
      done: Deferred.Deferred<void>,
    ) {
      // A model.updated during a list means the reply may predate discovery; list again.
      while (true) {
        modelStale.delete(key);
        const currentClient = client;
        yield* currentClient.model.list({ location: { directory } }).pipe(
          Effect.timeout("5 seconds"),
          Effect.tap((models) =>
            Effect.sync(() => {
              // Cold servers answer with an empty startup snapshot; keep it uncached.
              if (client !== currentClient || models.data.length === 0) return;
              const windows = new Map<string, number>();
              const variants = new Map<string, ReadonlySet<string>>();
              for (const model of models.data) {
                const slug = `${model.providerID}/${model.id}`;
                windows.set(slug, model.limit.input ?? model.limit.context);
                variants.set(slug, new Set(model.variants.map((variant) => variant.id)));
              }
              contextWindows.set(key, windows);
              modelVariants.set(key, variants);
            }),
          ),
          Effect.ignore({ log: true }),
        );
        // Retire in the same step as the stale check so a later model.updated starts a new list.
        if (!modelStale.has(key)) {
          if (modelRefreshes.get(key) === done) modelRefreshes.delete(key);
          return;
        }
      }
    });
    const startModelRefresh = (directory: string, markStaleIfInFlight = false) =>
      Effect.suspend(() => {
        const key = directoryKey(directory);
        if (!modelDirectories.has(key)) modelDirectories.set(key, directory);
        const inFlight = modelRefreshes.get(key);
        if (inFlight !== undefined) {
          if (markStaleIfInFlight) modelStale.add(key);
          return Effect.succeed(inFlight);
        }
        const done = Deferred.makeUnsafe<void>();
        modelRefreshes.set(key, done);
        return runModelRefresh(key, directory, done).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (modelRefreshes.get(key) !== done) return;
              modelStale.delete(key);
              modelRefreshes.delete(key);
            }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
          ),
          Effect.forkIn(sessionScope),
          Effect.as(done),
        );
      });
    const readModels = (directory: string) =>
      startModelRefresh(directory).pipe(Effect.flatMap(Deferred.await));
    const readModelsOnce = (cwd: string | null | undefined) => {
      const directory = directoryOf(cwd);
      return (contextWindows.get(directoryKey(directory))?.size ?? 0) > 0
        ? Effect.void
        : readModels(directory);
    };
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
    // Thread sessions, and the sessions of their subagents.
    const threads = new Map<string, ThreadState>();
    // A subagent's session, by its id, to the thread whose session started it.
    const childOwners = new Map<string, ThreadState>();
    // What OpenCode announced about a subagent's session, until its call names it.
    const announced = new Map<string, EventOf<"session.created">["data"]>();
    // Subagent sessions a dropped held execution started, and the subagents
    // they start, by the session the first of them was called from. Nothing
    // names them, so they no longer route to its thread; they stay here until
    // a Stop of that thread stops them or they are gone.
    const strays = new Map<string, ThreadState>();
    // Sessions of these threads with an execution running, seen on the stream.
    const busy = new Set<string>();
    const commandStarts = new Map<string, Deferred.Deferred<void>>();
    const pending = new Map<RuntimeRequestId, PendingRequest>();
    // Events and a wake's replay into its turn are handled one at a time, in order.
    const lock = yield* Semaphore.make(1);
    // Sessions whose `revert.clear` has not had its empty execution yet.
    const clearing = new Map<string, Deferred.Deferred<void>>();
    // Sessions a failed rollback may have left with a staged revert.
    const stagedReverts = new Set<string>();
    // Starting a turn and cutting the history take turns on a session: each
    // checks that the other is not running before its own requests yield.
    const sessionGates = yield* KeyedLock.make<string>();
    const exclusive =
      (providerThread: OrchestrationV2ProviderThread) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return effect;
        return sessionGates.withLock(sessionId, effect);
      };
    const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Queue.offer(events, event).pipe(Effect.asVoid);
    const ownerOf = (sessionId: string) => childOwners.get(sessionId) ?? threads.get(sessionId);
    /** Marks a run T3 ended while OpenCode may still run it (see `unsettled`). */
    const markUnsettled = (state: ThreadState) => {
      state.unsettled = true;
      state.unsettledStarted = busy.has(state.sessionId);
    };

    const newThreadState = (
      sessionId: string,
      providerThread: OrchestrationV2ProviderThread,
      directory: string,
      subagent: ThreadState["subagent"],
    ): ThreadState => ({
      sessionId,
      providerThread,
      active: undefined,
      model: undefined,
      unsettled: false,
      unsettledStarted: false,
      executionStarts: 0,
      directory,
      agent: "build",
      title: undefined,
      rules: undefined,
      policy: input.runtimePolicy,
      grants: [],
      calls: new Map(),
      subagent,
      wakes: [],
      reports: new Map(),
      leftovers: new Set(),
      stoppedChildren: new Set(),
      strandedSteers: new Set(),
      mcp: undefined,
      userMcp: [],
      startProblems: new Map(),
      instructions: undefined,
      childInstructions: undefined,
    });

    /** The thread whose session started this one, through any nesting. */
    const rootOf = (state: ThreadState): ThreadState => {
      let current = state;
      while (current.subagent !== undefined) current = current.subagent.call.state;
      return current;
    };

    /** A thread's session and its subagents' sessions, through any nesting. */
    const sessionsOf = (thread: ThreadState): ReadonlyArray<ThreadState> => [
      thread,
      ...[...threads.values()].filter((state) => {
        for (let above = state.subagent?.call.state; above; above = above.subagent?.call.state) {
          if (above === thread) return true;
        }
        return false;
      }),
    ];

    /**
     * A thread's `subagent` calls still running, its subagents' included: a
     * subagent's background call runs on after the call that made it ended.
     */
    const runningCalls = (thread: ThreadState): ReadonlyArray<SubagentCall> =>
      sessionsOf(thread).flatMap((state) => [...state.calls.values()]);

    /** A child may answer several callers that joined the same execution. */
    const callsAttachedTo = (child: ThreadState): ReadonlyArray<SubagentCall> => {
      const parent = child.subagent?.call.state;
      if (parent === undefined) return [];
      return [...parent.calls.values()].filter((candidate) => candidate.child === child);
    };

    /** The `subagent` calls that lead to a session, from its own up to the thread's. */
    const callsAbove = (sessionId: string) => {
      const calls: Array<SubagentCall> = [];
      let current = threads.get(sessionId);
      while (current?.subagent !== undefined) {
        calls.push(current.subagent.call);
        current = current.subagent.call.state;
      }
      return calls;
    };

    /**
     * The turn a request from `sessionId` is shown under. A background
     * subagent's goes to the turn that started it, whose run waits on the
     * subagent; anything else goes to the thread's running turn.
     */
    const requestTurn = (sessionId: string) => {
      const state = ownerOf(sessionId);
      if (state === undefined) return undefined;
      const calls = callsAbove(sessionId);
      const background = calls.filter((call) => call.background);
      if (background.length > 0) {
        // A background subagent outlives the one that launched it, so the root's turn takes its requests.
        return background.some((call) => isOrchestrationV2WorkActive(call.status))
          ? { state, turn: calls.at(-1)!.turn }
          : undefined;
      }
      return state.active === undefined ? undefined : { state, turn: state.active };
    };

    /**
     * What a session still owes its thread once the thread's turn ended:
     * background subagents, held executions, reports OpenCode queued for the
     * follow-up it will start, and anything a subagent's session still runs,
     * such as its own follow-up to such a report.
     */
    const owesWork = (state: ThreadState) =>
      state.wakes.length > 0 ||
      state.reports.size > 0 ||
      (state.subagent !== undefined && busy.has(state.sessionId)) ||
      [...state.calls.values()].some((call) => call.background);

    /** Work that outlives the thread's turn, on its own session or its subagents'. */
    const hasBackground = (thread: ThreadState) => sessionsOf(thread).some(owesWork);

    const setSessionStatus = (
      status: OrchestrationV2ProviderSession["status"],
      lastError: string | null,
    ) =>
      Effect.gen(function* () {
        // The session is shared by every thread on this instance and is persisted
        // once per attached thread, so a repeat of the same state is not worth a write.
        if (session.status === status && session.lastError === lastError) return;
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });

    const ordinalOf = (turn: ActiveTurn, nativeId: string) => {
      const known = turn.ordinals.get(nativeId);
      if (known !== undefined) return known;
      const next = turn.nextOrdinal++;
      turn.ordinals.set(nativeId, next);
      return next;
    };

    const itemBase = (
      state: ThreadState,
      turn: ActiveTurn,
      nativeId: string,
      status: OrchestrationV2TurnItem["status"],
      startedAt: DateTime.Utc,
      completedAt: DateTime.Utc | null,
      updatedAt: DateTime.Utc,
    ) => ({
      id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: nativeId }),
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
      providerThreadId: state.providerThread.id,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: ref(nativeId),
      parentItemId: null,
      ordinal: ordinalOf(turn, nativeId),
      status,
      title: null,
      startedAt,
      completedAt,
      updatedAt,
    });

    const emitNode = (
      state: ThreadState,
      turn: ActiveTurn,
      nativeId: string,
      kind: OrchestrationV2ExecutionNode["kind"],
      status: OrchestrationV2ExecutionNode["status"],
      startedAt: DateTime.Utc,
      completedAt: DateTime.Utc | null,
      nativeRef = nativeId,
    ) =>
      emit({
        type: "node.updated",
        driver,
        node: {
          id: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind,
          status,
          countsForRun: false,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(nativeRef),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt,
        },
      });

    /** One text or reasoning block, re-emitted with its accumulated text on every change. */
    const emitText = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      data: {
        readonly assistantMessageID: string;
        readonly ordinal: number;
        readonly text?: string;
      },
      kind: "text" | "reasoning",
      update: (current: string) => string,
      status: "running" | "completed" | "cancelled" = "text" in data ? "completed" : "running",
    ) {
      const nativeId = `${data.assistantMessageID}:${kind}:${data.ordinal}`;
      const updatedAt = yield* DateTime.now;
      const entry = turn.texts.get(nativeId) ?? {
        block: data,
        kind,
        startedAt: updatedAt,
        text: "",
      };
      entry.text = update(entry.text);
      const completed = status !== "running";
      if (status === "completed" && kind === "text") turn.answer = entry.text;
      if (status !== "completed") turn.completedBlocks.delete(nativeId);
      if (completed) turn.texts.delete(nativeId);
      else turn.texts.set(nativeId, entry);
      if (entry.text.length === 0 && (!completed || !turn.ordinals.has(nativeId))) return;
      // Some models send a "\n\n" text block before tool calls; publishing it leaves an empty message.
      if (kind === "text" && !turn.ordinals.has(nativeId) && entry.text.trim().length === 0) return;
      if (status === "completed") turn.completedBlocks.set(nativeId, entry.text);
      const completedAt = completed ? updatedAt : null;
      const nodeKind = kind === "text" ? "assistant_message" : "reasoning";
      yield* emitNode(state, turn, nativeId, nodeKind, status, entry.startedAt, completedAt);
      const base = itemBase(state, turn, nativeId, status, entry.startedAt, completedAt, updatedAt);
      if (kind === "reasoning") {
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: { ...base, type: "reasoning", text: entry.text, streaming: !completed },
        });
        return;
      }
      const messageId = idAllocator.derive.messageFromProviderItem({
        driver,
        nativeItemId: nativeId,
      });
      const message: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId: base.nodeId,
        role: "assistant",
        text: entry.text,
        attachments: [],
        streaming: !completed,
        createdAt: entry.startedAt,
        updatedAt,
      };
      yield* emit({ type: "message.updated", driver, message });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          type: "assistant_message",
          messageId,
          text: entry.text,
          streaming: !completed,
        },
      });
    });

    // Background reports delivered into a running turn never reach a wake, so show them here.
    const emitDeliveredReport = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      inboxId: string,
      report: BackgroundWorkReport,
    ) {
      const now = yield* DateTime.now;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(state, turn, inboxId, "completed", now, now, now),
          nodeId: turn.input.rootNodeId,
          type: "notification",
          ...backgroundWorkNotification([report]),
        },
      });
    });

    // OpenCode saves tool calls under their assistant message. The model can
    // reuse the same call id in its next message, including after a reconnect.
    const toolKey = (messageId: string, callId: string) => `${messageId}:tool:${callId}`;

    const emitTool = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      id: string,
      status: "running" | "completed" | "failed" | "interrupted",
      result?: {
        readonly output: string | undefined;
        readonly metadata: unknown;
        readonly files?: ReadonlyArray<OpenCodeToolFile>;
      },
    ) {
      const tool = turn.tools.get(id);
      if (tool === undefined) return;
      const updatedAt = yield* DateTime.now;
      const startedAt = tool.startedAt;
      const completedAt = status === "running" ? null : updatedAt;
      const nativeId = `${turn.scope}${id}`;
      const nativeRef = `${turn.scope}${tool.id}`;
      const itemWith = (shown: typeof status) =>
        openCodeToolTurnItem(
          {
            ...itemBase(state, turn, nativeId, shown, startedAt, completedAt, updatedAt),
            nativeItemRef: ref(nativeRef),
          },
          {
            name: tool.name,
            input: tool.input,
            output: result?.output,
            files: result?.files,
            completedMetadata: status === "completed" ? result?.metadata : undefined,
          },
        );
      const reported = itemWith(status);
      // Stop kills a running command. OpenCode reports only that it ended without an exit code of 0.
      const stopped = turn.interrupted && reported.status === "failed";
      const turnItem = stopped ? itemWith("interrupted") : reported;
      yield* emitNode(
        state,
        turn,
        nativeId,
        "tool_call",
        stopped ? "interrupted" : turnItem.status === "failed" ? "failed" : status,
        startedAt,
        completedAt,
        nativeRef,
      );
      yield* emit({ type: "turn_item.updated", driver, turnItem });
      const metadata = result?.metadata;
      if (
        tool.name !== "execute" ||
        metadata === null ||
        typeof metadata !== "object" ||
        !("toolCalls" in metadata) ||
        turn.recoveredCodeModeWrappers.has(nativeId)
      )
        return;
      turn.recoveredCodeModeWrappers.add(nativeId);
      const owner = rootOf(state).providerThread.appThreadId ?? turn.input.threadId;
      const calls = openCodeCodeModeToolCalls(metadata, yield* mcpServerNameFor(owner));
      const keyedCalls = calls.map((call) => ({
        ...call,
        key: `${call.name}:${McpProviderSessions.hashToolInput(call.input)}`,
      }));
      const repeats = new Map<string, number>();
      for (const { key } of keyedCalls) repeats.set(key, (repeats.get(key) ?? 0) + 1);
      for (const { index, name, input, key } of keyedCalls) {
        if (repeats.get(key) !== 1) continue;
        const output = yield* mcpSessions.takeToolResult(owner, name, input, { exact: true });
        if (output === undefined) continue;
        const itemId = `${nativeId}:${name}:${index}`;
        const compact = compactDynamicToolOutput(output);
        const nestedStatus = compact?.isError ? "failed" : "completed";
        yield* emitNode(state, turn, itemId, "tool_call", nestedStatus, startedAt, updatedAt);
        yield* emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...itemBase(state, turn, itemId, nestedStatus, startedAt, updatedAt, updatedAt),
            type: "dynamic_tool",
            title: null,
            toolName: `t3-code.${name}`,
            input:
              name === HTML_RENDER_TOOL_NAME ? { title: input.title, height: input.height } : input,
            output,
          },
        });
      }
    });

    /** The turn's compaction item; its summary is the text OpenCode carries forward. */
    const emitRetry = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      status: "running" | "completed" | "interrupted" | "cancelled",
    ) {
      if (turn.retry === undefined) return;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: makeProviderRetryTurnItem({
          driver,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: turn.input.rootNodeId,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          itemOrdinal: ordinalOf(turn, `terminal-failure:${turn.providerTurn.id}`),
          ...turn.retry,
          status,
          updatedAt: yield* DateTime.now,
        }),
      });
      if (status !== "running") turn.retry = undefined;
    });

    const emitCompaction = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      status: "running" | "completed" | "failed" | "interrupted",
      summary?: string,
    ) {
      const compaction = turn.compaction;
      if (compaction === undefined) return;
      const updatedAt = yield* DateTime.now;
      const completedAt = status === "running" ? null : updatedAt;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(
            state,
            turn,
            compaction.nativeId,
            status,
            compaction.startedAt,
            completedAt,
            updatedAt,
          ),
          nodeId: turn.input.rootNodeId,
          type: "compaction",
          driver,
          title:
            status === "running"
              ? "Compacting context"
              : status === "completed"
                ? "Context compacted"
                : status === "failed"
                  ? "Compaction failed"
                  : "Compaction interrupted",
          ...(summary === undefined || summary.length === 0 ? {} : { summary }),
        },
      });
      if (status !== "running") turn.compaction = undefined;
    });

    // A background child's question outlives its parent's turn; keep the ingestor from dismissing it.
    const retainedRequestsOf = (turn: ActiveTurn) => {
      const ids = [...pending.values()].flatMap((entry) =>
        entry.turn === turn ? [entry.request.id] : [],
      );
      return ids.length === 0 ? {} : { retainedRuntimeRequestIds: ids };
    };

    const emitProviderTurn = (turn: ActiveTurn, providerTurn: OrchestrationV2ProviderTurn) => {
      return emit({
        type: "provider_turn.updated",
        driver,
        threadId: turn.input.threadId,
        providerTurn,
        ...(providerTurn.completedAt === null ? {} : retainedRequestsOf(turn)),
      });
    };

    /** Adds a step's tokens to its turn. A step read back after a reconnect can still arrive too. */
    const countStep = Effect.fnUntraced(function* (
      turn: ActiveTurn,
      messageId: string,
      tokens: Tokens,
      source: "event" | "history",
    ) {
      // A step without a model request says nothing about the size of the context.
      const { input, output, reasoning, cache } = tokens;
      if (input + output + reasoning + cache.read + cache.write === 0) return;
      const counted = turn.steps.get(messageId);
      if (counted !== undefined && (source === "history" || counted === "history")) return;
      turn.steps.set(messageId, source);
      turn.lastStep = tokens;
      turn.usage.input += tokens.input + tokens.cache.read + tokens.cache.write;
      turn.usage.cached += tokens.cache.read;
      turn.usage.cacheWrite += tokens.cache.write;
      turn.usage.output += tokens.output + tokens.reasoning;
      turn.usage.reasoning += tokens.reasoning;
      const window = windowOf(turn.input.runtimePolicy.cwd, turn.input.modelSelection.model);
      if (window === undefined) {
        yield* startModelRefresh(directoryOf(turn.input.runtimePolicy.cwd));
      }
      // A long turn, like a subagent's only one, would otherwise show no context usage until it ends.
      yield* emitProviderTurn(turn, {
        ...turn.providerTurn,
        tokenUsage: stepTokenUsage(tokens, window, yield* DateTime.now),
      });
    });

    const makeTurn = (
      owner: TurnOwner,
      providerTurn: OrchestrationV2ProviderTurn,
      options: { readonly scope: string; readonly awaitingStart: boolean },
    ): ActiveTurn => ({
      input: owner,
      server: client,
      providerTurn,
      answer: undefined,
      texts: new Map(),
      completedBlocks: new Map(),
      pendingInputs: new Map(),
      tools: new Map(),
      ordinals: new Map(),
      nextOrdinal: providerTurn.ordinal * 100 + 1,
      usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      steps: new Map(),
      lastStep: undefined,
      generation: makeOpenCodeGeneration(),
      before: undefined,
      compaction: undefined,
      retry: undefined,
      compactions: 0,
      interrupted: false,
      interruptAttempts: 0,
      stopRequests: 0,
      interruptConfirmed: false,
      unsent: false,
      steers: new Map(),
      settledInbox: new Set(),
      recoveredCodeModeWrappers: new Set(),
      heldEnd: undefined,
      awaitingStart: options.awaitingStart,
      scope: options.scope,
      usedSubagents: false,
    });

    /** A subagent call as its parent turn's item, node and subagent row. */
    const emitSubagent = Effect.fnUntraced(function* (call: SubagentCall) {
      const updatedAt = yield* DateTime.now;
      const { turn, state } = call;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: call.nativeId,
      });
      const completedAt = isOrchestrationV2WorkActive(call.status)
        ? null
        : (call.completedAt ?? updatedAt);
      const childProviderThreadId = call.child?.providerThread.id ?? null;
      const childThreadId = call.child?.subagent?.appThread.id ?? null;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: "subagent",
          status: call.status,
          countsForRun: false,
          providerThreadId: childProviderThreadId ?? state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(call.nativeRef),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: call.startedAt,
          completedAt,
        },
      });
      yield* emit({
        type: "subagent.updated",
        driver,
        subagent: {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childProviderThreadId,
          childThreadId,
          nativeTaskRef: ref(call.nativeRef),
          prompt: call.prompt,
          title: call.title,
          model: call.model,
          ...(call.agent === undefined ? {} : { nativeType: call.agent }),
          status: call.status,
          result: call.result,
          startedAt: call.startedAt,
          completedAt,
          updatedAt,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId: call.nativeId }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: ref(call.nativeRef),
          parentItemId: null,
          ordinal: call.ordinal,
          status: call.status,
          title: call.title,
          startedAt: call.startedAt,
          completedAt,
          updatedAt,
          type: "subagent",
          subagentId: nodeId,
          origin: "provider_native",
          driver,
          providerInstanceId: instanceId,
          childThreadId,
          prompt: call.prompt,
          result: call.result,
        },
      });
      yield* syncRoster(rootOf(call.state));
    });

    /**
     * Lists a thread's background subagents on its provider thread, as typed
     * `subagent` work: the thread shows it waits on them after its turn ends,
     * and a Stop reaches them. Emitted only when the list changes.
     */
    const syncRoster = Effect.fnUntraced(function* (state: ThreadState) {
      const roster = runningCalls(state)
        .filter((call) => call.background)
        .map((call) => ({
          taskId: call.nativeId,
          kind: "subagent" as const,
          ...(call.title?.trim() ? { description: call.title.trim() } : {}),
          ...(call.child?.subagent === undefined
            ? {}
            : { childThreadId: call.child.subagent.appThread.id }),
        }));
      const current = state.providerThread.pendingBackgroundTasks ?? [];
      if (
        current.length === roster.length &&
        current.every(
          (task, index) =>
            task.taskId === roster[index]?.taskId &&
            task.description === roster[index]?.description &&
            (task.kind === "subagent" ? task.childThreadId : undefined) ===
              roster[index]?.childThreadId,
        )
      ) {
        return;
      }
      state.providerThread = {
        ...state.providerThread,
        pendingBackgroundTasks: roster,
        updatedAt: yield* DateTime.now,
      };
      yield* emit({
        type: "provider_thread.updated",
        driver,
        providerThread: state.providerThread,
      });
    });

    const withReportedModel = (
      providerThread: OrchestrationV2ProviderThread,
      model: ModelRef | undefined,
    ): OrchestrationV2ProviderThread => {
      if (model === undefined) return providerThread;
      const modelSelection: ModelSelection = {
        instanceId,
        model: `${model.providerID}/${model.id}`,
        options: model.variant === undefined ? [] : [{ id: "variant", value: model.variant }],
      };
      if (
        providerThread.nativeMetadata?.modelSelection !== undefined &&
        modelSelectionsEqual(providerThread.nativeMetadata.modelSelection, modelSelection)
      )
        return providerThread;
      return {
        ...providerThread,
        nativeMetadata: { ...providerThread.nativeMetadata, modelSelection },
      };
    };

    // Native sessions do not inherit the parent's instructions. Write as
    // soon as OpenCode names a child, without blocking the event stream.
    const instructChild = Effect.fnUntraced(function* (owner: ThreadState, childId: string) {
      const target = owner.childInstructions;
      if (!target || target.sent.has(childId)) return;
      target.sent.add(childId);
      yield* client.session.instructions.entry
        .put({
          sessionID: Session.ID.make(childId),
          key: INSTRUCTIONS_KEY,
          value: target.value,
        })
        .pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.catch((error) => {
            target.sent.delete(childId);
            return Effect.logWarning(
              "Could not give an OpenCode subagent SSHCode's instructions.",
              error,
            );
          }),
          Effect.forkIn(sessionScope, { startImmediately: true }),
        );
    });

    /**
     * Gives a subagent call its session once both are known: OpenCode names
     * the session on the call's progress, and announces it just before. The
     * session becomes a child thread under the call's item.
     */
    const attachChild = Effect.fnUntraced(function* (call: SubagentCall, childId: string) {
      if (call.child !== undefined) return;
      // A resumed child may have no creation event in this session.
      yield* instructChild(rootOf(call.state), childId);
      const info = announced.get(childId);
      announced.delete(childId);
      const now = yield* DateTime.now;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: call.nativeId,
      });
      const childThreadId = idAllocator.derive.threadFromProviderThread({
        driver,
        nativeThreadId: childId,
        providerInstanceId: instanceId,
      });
      const providerThreadId = idAllocator.derive.providerThread({
        driver,
        nativeThreadId: childId,
        providerInstanceId: instanceId,
      });
      // OpenCode announces a session when it makes it, so this one was there before and its chat
      // may be stored with a title, a model and turns of its own.
      const askedAgain = info === undefined;
      const storedTurns = askedAgain
        ? yield* (
            call.turn.input.readLatestProviderTurnOrdinal?.({
              threadId: childThreadId,
              providerThreadId,
            }) ?? Effect.succeed(0)
          )
        : 0;
      // Asked back to work, a subagent goes on with the model it had.
      const reported = threads.get(childId)?.providerThread.nativeMetadata?.modelSelection;
      call.model =
        info?.model === undefined
          ? (call.model ?? reported?.model ?? null)
          : `${info.model.providerID}/${info.model.id}`;
      call.title = call.title ?? info?.title ?? null;
      const parentThread = call.turn.input.appThread;
      const appThread = makeSubagentChildThread({
        parentThread,
        childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: providerThreadId,
        providerInstanceId: instanceId,
        modelSelection: {
          instanceId,
          model: call.model ?? call.turn.input.modelSelection.model,
        },
        title: subagentThreadTitle({
          parentTitle: parentThread.title,
          title: call.title,
          prompt: call.prompt,
          ordinal: call.ordinal,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: input.providerSessionId,
        appThreadId: childThreadId,
        ownerNodeId: nodeId,
        nativeThreadRef: ref(childId),
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      // A subagent called again keeps its session's state: how many turns it
      // ran (each one's native id is its own), its grants and rules, and the
      // background work an earlier call left running, which Stop must reach.
      const previous = threads.get(childId);
      if (previous?.active !== undefined) call.run = previous.subagent?.turns;
      const subagent = {
        call,
        appThread,
        turns: Math.max(previous?.subagent?.turns ?? 0, storedTurns),
        prompt: call.prompt,
        queued: undefined,
      };
      const child =
        previous ?? newThreadState(childId, providerThread, call.state.directory, subagent);
      child.subagent = subagent;
      child.model = info?.model ?? child.model;
      child.providerThread = withReportedModel(providerThread, child.model);
      child.directory = call.state.directory;
      child.agent = info?.agent ?? call.agent ?? child.agent;
      // OpenCode gives a new session its parent's rules, which are the thread's.
      child.rules = info?.permissions ?? child.rules;
      threads.set(childId, child);
      childOwners.set(childId, rootOf(call.state));
      call.child = child;
      // A subagent's own turn has no run. The outermost call's run shows the chat, also
      // when that run's turn has ended and this subagent was started after it.
      const runId = callsAbove(childId).at(-1)?.turn.input.runId ?? null;
      yield* emit({
        type: "app_thread.created",
        driver,
        appThread,
        ...(askedAgain ? { createOnly: true } : {}),
        ...(runId === null ? {} : { runId }),
      });
      yield* emit({
        type: "provider_thread.updated",
        driver,
        providerThread: child.providerThread,
      });
      yield* emitSubagent(call);
      // A session called again was not made now, so it may hold the rules of
      // a mode the thread has left. OpenCode applies a rules change to the
      // asks after it, so it gets the thread's as soon as its call names it.
      if (askedAgain) {
        yield* writeRules(child, rootOf(call.state).policy).pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.ignore({ log: true }),
        );
      }
    });

    /**
     * Ends a subagent call and every call under it that is still running. A
     * background one outlives the call that made it, as it outlives a turn,
     * unless that call failed.
     */
    const settleCall: (
      call: SubagentCall,
      status: OrchestrationV2Subagent["status"],
      result?: string,
    ) => Effect.Effect<void> = Effect.fnUntraced(function* (call, status, result) {
      if (!isOrchestrationV2WorkActive(call.status)) return;
      call.status = status;
      call.completedAt = yield* DateTime.now;
      if (result !== undefined) call.result = result;
      call.state.calls.delete(call.toolId);
      const child = call.child;
      if (child !== undefined) {
        // A snapshot: settling a call removes it from the map.
        for (const nested of Array.from(child.calls.values())) {
          if (nested.background) continue;
          yield* settleCall(nested, status === "completed" ? "interrupted" : status);
        }
        if (child.active !== undefined && status !== "completed") {
          yield* finishTurn(child, { status: "interrupted" });
        }
        child.providerThread = {
          ...child.providerThread,
          status: "idle",
          updatedAt: call.completedAt,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: child.providerThread,
        });
      }
      yield* emitSubagent(call);
    });

    // OpenCode drops the reports it owed for cancelled work. Only a whole
    // confirmation line counts, since errors echo the requested ID too.
    const settleCancellations = Effect.fnUntraced(function* (
      state: ThreadState,
      ids: unknown,
      output: string,
    ) {
      if (!Array.isArray(ids)) return;
      const lines = new Set(output.split(/\r?\n/));
      for (const id of new Set<unknown>(ids)) {
        if (typeof id !== "string" || !lines.has(`Cancelled ${id}.`)) continue;
        const child = threads.get(id);
        if (child?.subagent?.call.state !== state) continue;
        for (const call of [...runningCalls(child).toReversed(), ...callsAttachedTo(child)]) {
          // A previous run can already have answered and only be waiting on its report.
          if (call.run !== call.child?.subagent?.call.run && call.answer !== undefined)
            yield* settleCall(call, "completed", call.answer);
          else yield* settleCall(call, "interrupted");
        }
      }
    });

    /**
     * Opens the runless turn a subagent's session runs each execution in, on
     * its child thread, with the prompt it answers as the turn's user message.
     */
    const startChildTurn = Effect.fnUntraced(function* (child: ThreadState) {
      const subagent = child.subagent;
      if (subagent === undefined || child.active !== undefined) return;
      subagent.turns += 1;
      for (const call of callsAttachedTo(child)) call.run ??= subagent.turns;
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${child.sessionId}:turn:${subagent.turns}`;
      const rootNodeId = idAllocator.derive.nodeFromProviderItem({
        driver,
        nativeItemId: `${nativeTurnId}:root`,
      });
      const providerTurn: OrchestrationV2ProviderTurn = {
        id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
        providerThreadId: child.providerThread.id,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: ref(nativeTurnId, "weak"),
        ordinal: subagent.turns,
        status: "running",
        startedAt,
        completedAt: null,
      };
      const turn = makeTurn(
        {
          appThread: subagent.appThread,
          threadId: subagent.appThread.id,
          runId: null,
          runOrdinal: subagent.call.turn.input.runOrdinal,
          rootNodeId,
          modelSelection: subagent.appThread.modelSelection,
          runtimePolicy: subagent.call.turn.input.runtimePolicy,
          readLatestProviderTurnOrdinal: subagent.call.turn.input.readLatestProviderTurnOrdinal,
        },
        providerTurn,
        { scope: `${child.sessionId}:`, awaitingStart: false },
      );
      turn.before = subagent.queued;
      subagent.queued = undefined;
      child.active = turn;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: rootNodeId,
          threadId: turn.input.threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: false,
          providerThreadId: child.providerThread.id,
          providerTurnId: providerTurn.id,
          nativeItemRef: ref(nativeTurnId, "weak"),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        },
      });
      yield* emitProviderTurn(turn, providerTurn);
      const prompt = subagent.prompt;
      subagent.prompt = undefined;
      if (prompt !== undefined && prompt.length > 0) {
        const nativeId = `${nativeTurnId}:prompt`;
        const artifacts = makeSubagentConversationArtifacts({
          messageId: idAllocator.derive.messageFromProviderItem({ driver, nativeItemId: nativeId }),
          senderThreadId: subagent.call.turn.input.threadId,
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: nativeId,
          }),
          threadId: turn.input.threadId,
          rootNodeId,
          providerThreadId: child.providerThread.id,
          providerTurnId: providerTurn.id,
          nativeItemRef: ref(nativeId, "weak"),
          role: "user",
          text: prompt,
          ordinal: ordinalOf(turn, nativeId),
          now: startedAt,
        });
        yield* emit({ type: "message.updated", driver, message: artifacts.message });
        yield* emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
      }
    });

    /**
     * Asks the orchestrator for the continuation turn a held wake needs. It
     * names the subagents whose end woke the thread. A wake a Stop or an
     * earlier turn already took needs no turn, so its offer is dropped.
     */
    const offerWake = Effect.fnUntraced(function* (state: ThreadState, wake: Wake) {
      const route = state.providerThread.appThreadId;
      if (route === null || wake.messageId === undefined) return;
      const notification = backgroundWorkNotification(wake.reports);
      yield* continuationRequests.offer({
        threadId: route,
        providerThreadId: state.providerThread.id,
        driver,
        detail: wake.detail,
        messageId: wake.messageId,
        ...(notification === null ? {} : { notification }),
        dispatchIfCurrent: (dispatch) =>
          wake.dropped ? Effect.succeed(Option.none()) : Effect.map(dispatch, Option.some),
      });
    });

    // OpenCode announces a child's session before the call's progress names
    // it, so a call without a child yet is stopped through its caller's
    // announced children.
    const announcedTo = (caller: ThreadState) =>
      [...announced.values()].flatMap((info) =>
        info.parentID === caller.sessionId ? [info.sessionID] : [],
      );
    const childrenOf = (call: SubagentCall) =>
      call.child === undefined ? announcedTo(call.state) : [call.child.sessionId];

    // At the end of a turn we already hold the event lock. Send the late
    // interrupts together so a stalled child cannot delay every later one.
    const interruptChildren = Effect.fnUntraced(function* (
      calls: readonly SubagentCall[],
      underLock: boolean,
    ) {
      // Each child reports to the session that called it, so its marker goes
      // on that caller's state: the thread's own, or a subagent's for a nested one.
      const children = new Map(
        calls.flatMap((call) => childrenOf(call).map((childId) => [childId, call.state] as const)),
      );
      for (const call of calls) call.stopped = true;
      const unreached = new Set<string>();
      yield* Effect.forEach(
        children,
        ([childId, caller]) =>
          Effect.gen(function* () {
            caller.stoppedChildren.add(childId);
            const reached = yield* client.session
              .interrupt({ sessionID: Session.ID.make(childId) })
              .pipe(
                // A session that is gone runs nothing.
                Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
                Effect.timeout(INTERRUPT_TIMEOUT),
                Effect.tapCause((cause) =>
                  Effect.logWarning("Could not stop an OpenCode subagent.", cause),
                ),
                Effect.exit,
                Effect.map(Exit.isSuccess),
              );
            if (!reached) unreached.add(childId);
          }),
        { concurrency: underLock ? "unbounded" : 1, discard: true },
      );
      return calls.filter((call) => !childrenOf(call).some((id) => unreached.has(id)));
    });

    const finishTurn = Effect.fnUntraced(function* (
      state: ThreadState,
      terminal: TurnTerminal,
      threadDisposition: "reusable" | "broken" = "reusable",
    ) {
      const turn = state.active;
      if (turn === undefined) return;
      const directory = directoryOf(turn.input.runtimePolicy.cwd);
      const lastStep = turn.lastStep;
      let window = windowOf(turn.input.runtimePolicy.cwd, turn.input.modelSelection.model);
      // Await any cold-start catalog refresh before clearing state.active so interruption keeps the turn recoverable.
      const waitedForModels =
        lastStep !== undefined &&
        window === undefined &&
        threadDisposition === "reusable" &&
        terminal.status === "completed";
      if (waitedForModels) {
        const done = yield* startModelRefresh(directory);
        yield* Deferred.await(done).pipe(Effect.timeout("2 seconds"), Effect.ignore);
        if (state.active !== turn) return;
        if (turn.steers.size > 0) {
          turn.heldEnd = terminal;
          return;
        }
        window = windowOf(turn.input.runtimePolicy.cwd, turn.input.modelSelection.model);
      }
      // Background subagents have their own sessions, so only losing OpenCode's session ends them.
      const endsBackground = terminal.status === "failed" && threadDisposition === "broken";
      state.active = undefined;
      for (const inboxID of turn.steers.keys()) state.strandedSteers.add(inboxID);
      // OpenCode drops a request when the asking session's execution ends. A
      // subagent's request shown on this turn ends with it too, unless the
      // subagent runs in the background.
      for (const entry of pending.values()) {
        const background = callsAbove(entry.sessionId).some((call) => call.background);
        if (
          entry.sessionId === state.sessionId ||
          (endsBackground ? entry.state === state : entry.turn === turn && !background)
        ) {
          yield* settleRequest(entry, "cancelled");
        }
      }
      const completedAt = yield* DateTime.now;
      // Blocks still open when the execution ends are final as they stand.
      for (const open of turn.texts.values()) {
        yield* emitText(state, turn, open.block, open.kind, (text) => text, "completed");
      }
      for (const [id, tool] of turn.tools) {
        if (!tool.open) continue;
        tool.open = false;
        yield* emitTool(
          state,
          turn,
          id,
          terminal.status === "completed" ? "completed" : "interrupted",
        );
      }
      // A foreground subagent ends with the turn that waits on it. A background
      // one outlives that turn (a user Stop has already stopped it).
      // A snapshot: settling a call removes it from the map.
      for (const call of endsBackground ? runningCalls(state) : Array.from(state.calls.values())) {
        if (!endsBackground && (call.turn !== turn || call.background)) continue;
        yield* settleCall(call, terminal.status === "completed" ? "completed" : terminal.status);
      }
      if (state.subagent !== undefined) {
        yield* emit({
          type: "node.updated",
          driver,
          node: {
            id: turn.input.rootNodeId,
            threadId: turn.input.threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: turn.input.rootNodeId,
            kind: "root_turn",
            status: terminal.status,
            countsForRun: false,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: turn.providerTurn.nativeTurnRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: turn.providerTurn.startedAt,
            completedAt,
          },
        });
      }
      yield* emitCompaction(state, turn, terminal.status === "failed" ? "failed" : "interrupted");
      yield* emitProviderTurn(turn, {
        ...turn.providerTurn,
        status: terminal.status,
        completedAt,
        ...(terminal.status !== "completed" && turn.unsent ? { promptDropped: true as const } : {}),
        turnTokenUsage: turnTokenUsage(turn, terminal.status),
        ...(lastStep === undefined
          ? {}
          : { tokenUsage: stepTokenUsage(lastStep, window, completedAt) }),
      });
      // A subagent's session is its call's to settle: a turn there is runless,
      // and T3 has no terminal to wait on.
      if (state.subagent !== undefined) {
        for (const attached of callsAttachedTo(state)) {
          if (attached.run === state.subagent.turns) attached.answer = turn.answer;
        }
        const call = state.subagent.call;
        if (terminal.status === "failed") {
          // A failed child sends no report for its parent to read.
          for (const attached of callsAttachedTo(state)) {
            yield* settleCall(attached, "failed", terminal.failure.message);
          }
        } else if (!call.background && terminal.status !== "completed") {
          yield* settleCall(call, terminal.status);
        }
        return;
      }
      state.providerThread = {
        ...state.providerThread,
        status: threadDisposition === "broken" ? "error" : "idle",
        updatedAt: completedAt,
      };
      yield* emit({
        type: "provider_thread.updated",
        driver,
        providerThread: state.providerThread,
      });
      if (turn.stopBackgroundOnEnd && !endsBackground) {
        const late = runningCalls(state).filter((call) => call.background && !call.stopped);
        for (const caller of sessionsOf(state)) {
          for (const report of caller.reports.values()) caller.stoppedChildren.add(report.sourceId);
        }
        for (const call of yield* interruptChildren(late, true))
          yield* settleCall(call, "interrupted");
      }
      const anyActive = [...threads.values()].some(
        (candidate) => candidate.subagent === undefined && candidate.active !== undefined,
      );
      yield* setSessionStatus(pending.size > 0 ? "waiting" : anyActive ? "running" : "ready", null);
      const base = {
        type: "turn.terminal" as const,
        driver,
        // The provider thread the turn started on. After a native fork the
        // session's own thread has a fresh id, and the terminal must name the
        // thread the start was recorded against.
        providerThreadId: turn.providerTurn.providerThreadId,
        providerTurnId: turn.providerTurn.id,
        runOrdinal: turn.input.runOrdinal,
        threadDisposition,
        ...retainedRequestsOf(turn),
      };
      const { retry } = turn;
      if (terminal.status !== "failed") yield* emitRetry(state, turn, terminal.status);
      yield* emit(
        terminal.status === "failed"
          ? {
              ...base,
              status: "failed",
              failure: terminal.failure,
              failureItemOrdinal: ordinalOf(turn, `terminal-failure:${turn.providerTurn.id}`),
              ...(!endsBackground && runningCalls(state).some((call) => call.background)
                ? { childTurnsContinue: true as const }
                : {}),
              ...(retry === undefined
                ? {}
                : { retry: retry.retry, retryStartedAt: retry.startedAt }),
            }
          : { ...base, status: terminal.status, failure: null },
      );
      // A spawned server lists its models lazily, so a window still unknown is
      // read again for the next turn, off this stream so it never delays one.
      if (window === undefined && !waitedForModels && threadDisposition === "reusable") {
        yield* startModelRefresh(directory);
      }
    });

    /**
     * Ends the turn a request SSHCode could not answer would block, and stops the
     * session: OpenCode waits on an unanswered request forever. The stopped
     * run's end is its own, not the next turn's.
     */
    const abandonRequest = Effect.fnUntraced(function* (state: ThreadState, reason: string) {
      yield* Effect.logWarning("Could not answer an OpenCode request; ending its turn.", {
        reason,
      });
      if (state.active === undefined) return;
      markUnsettled(state);
      yield* finishTurn(state, {
        status: "failed",
        failure: makeProviderFailure({
          message:
            "OpenCode asked something SSHCode couldn't answer, so its turn was stopped. Try again to go on.",
          class: "provider_error",
        }),
      });
      yield* client.session
        .interrupt({ sessionID: Session.ID.make(state.sessionId) })
        .pipe(Effect.timeout("2 seconds"), Effect.ignore({ log: true }));
    });

    /** Stops tracking a request; the session is waiting only while any remain. */
    const forgetRequest = Effect.fnUntraced(function* (entry: PendingRequest) {
      if (!pending.delete(entry.request.id)) return false;
      if (pending.size === 0 && session.status === "waiting") {
        yield* setSessionStatus("running", null);
      }
      return true;
    });

    /**
     * Settles a request OpenCode answered or dropped on its own. T3's own
     * answers are only forgotten: the orchestrator already recorded them.
     */
    const settleRequest = Effect.fnUntraced(function* (
      entry: PendingRequest,
      status: "resolved" | "cancelled",
    ) {
      if (!(yield* forgetRequest(entry)) || entry.answering) return;
      const now = yield* DateTime.now;
      const itemStatus = status === "resolved" ? "completed" : "cancelled";
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: entry.turn.input.threadId,
        runtimeRequest: { ...entry.request, status, resolvedAt: now },
      });
      yield* emit({
        type: "node.updated",
        driver,
        node: { ...entry.node, status: itemStatus, completedAt: now },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...entry.item, status: itemStatus, completedAt: now, updatedAt: now },
      });
    });

    /**
     * Stops a run no turn of T3's waits on (one a Stop left running, or one
     * found asking after a reconnect): a reject without a message and a
     * cancelled form both end OpenCode's execution. Its end is not a turn's.
     */
    const stopStaleRequest = (
      sessionId: string,
      native: { readonly type: "permission" | "form"; readonly id: string },
    ): Effect.Effect<void> =>
      native.type === "permission"
        ? client.permission
            .reply({
              sessionID: Session.ID.make(sessionId),
              requestID: Permission.ID.make(native.id),
              decision: "reject",
            })
            .pipe(
              Effect.catchTags(permissionGone),
              Effect.timeout(REQUEST_REPLY_TIMEOUT),
              Effect.ignore({ log: true }),
            )
        : client.session.form
            .cancel({ sessionID: sessionId, formID: Form.ID.make(native.id) })
            .pipe(
              Effect.catchTags(formGone),
              Effect.timeout(REQUEST_REPLY_TIMEOUT),
              Effect.ignore({ log: true }),
            );

    /**
     * Stops what a session still waits on when this runtime first loads it:
     * T3 shows none of those requests (a restart or a closed session expired
     * them), and OpenCode would wait on them forever.
     */
    const stopLeftoverRequests = Effect.fnUntraced(function* (state: ThreadState) {
      const sessionID = Session.ID.make(state.sessionId);
      const listed = yield* Effect.all([
        client.permission.list({ sessionID }),
        client.session.form.list({ sessionID }),
      ]).pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
      if (listed._tag === "None") {
        return yield* Effect.logWarning("Could not list an OpenCode session's open requests.");
      }
      const [permissions, forms] = listed.value;
      if (permissions.length === 0 && forms.length === 0) return;
      // The stopped run's end is not the next turn's.
      markUnsettled(state);
      for (const request of permissions) {
        yield* stopStaleRequest(state.sessionId, { type: "permission", id: request.id });
      }
      for (const form of forms) {
        yield* stopStaleRequest(state.sessionId, { type: "form", id: form.id });
      }
    });

    /**
     * Shows a permission ask or question form on the thread whose session (or
     * subagent session) asked, under that thread's running turn. A request no
     * turn of T3's is waiting on is left for OpenCode's own clients.
     */
    const showRequest = Effect.fnUntraced(function* (
      sessionId: string,
      native: PendingRequest["native"],
      body:
        | {
            readonly type: "approval_request";
            readonly requestKind: Extract<
              OrchestrationV2TurnItem,
              { type: "approval_request" }
            >["requestKind"];
            readonly prompt: string;
            readonly options: Extract<
              OrchestrationV2TurnItem,
              { type: "approval_request" }
            >["options"];
          }
        | {
            readonly type: "user_input_request";
            readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
          },
    ) {
      const target = requestTurn(sessionId);
      if (target === undefined) return;
      const { state, turn } = target;
      if ([...pending.values()].some((entry) => entry.native.id === native.id)) return;
      const now = yield* DateTime.now;
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver,
        providerTurnId: turn.providerTurn.id,
        nativeRequestId: native.id,
      });
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: turn.providerTurn.id,
        nativeRequestRef: ref(native.id),
        kind: body.type === "approval_request" ? body.requestKind : "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: input.providerSessionId },
        createdAt: now,
        resolvedAt: null,
      };
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind: body.type,
        status: "waiting",
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(native.id),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const base = {
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(native.id),
        parentItemId: null,
        ordinal: ordinalOf(turn, native.id),
        status: "waiting" as const,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const item: OrchestrationV2TurnItem =
        body.type === "approval_request"
          ? {
              ...base,
              title: native.type === "permission" ? native.action : null,
              type: "approval_request",
              requestId,
              requestKind: body.requestKind,
              prompt: body.prompt,
              ...(body.options === undefined ? {} : { options: body.options }),
            }
          : {
              ...base,
              title: "User input",
              type: "user_input_request",
              requestId,
              questions: body.questions,
            };
      pending.set(requestId, {
        request,
        item,
        node,
        state,
        turn,
        sessionId,
        answering: false,
        native,
      });
      yield* emit({ type: "node.updated", driver, node });
      // A client can answer as soon as the pending request is stored. Its card must already exist.
      yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: turn.input.threadId,
        runtimeRequest: request,
      });
      yield* setSessionStatus("waiting", null);
    });

    const onPermissionAsked = Effect.fnUntraced(function* (data: Permission.Request) {
      // The asking session's own turn knows the tool: a subagent's session runs its own.
      const turn = threads.get(data.sessionID)?.active;
      const toolName =
        data.source === undefined
          ? undefined
          : turn?.tools.get(toolKey(data.source.messageID, data.source.id))?.name;
      const save = data.save ?? [];
      yield* showRequest(
        data.sessionID,
        { type: "permission", id: data.id, action: data.action, resources: data.resources, save },
        {
          type: "approval_request",
          requestKind: openCodePermissionRequestKind(data.action, toolName),
          prompt: data.resources.length === 0 ? data.action : data.resources.join("\n"),
          // "Always" in OpenCode saves a grant for the whole project, so the
          // session-wide choice is T3's own rule on this session instead.
          options: [
            { decision: "cancel", label: "Cancel" },
            { decision: "decline", label: "Decline" },
            ...(save.length > 0
              ? [
                  {
                    decision: "acceptForSession" as const,
                    label: sessionGrantLabel(data.action, save),
                  },
                ]
              : []),
            { decision: "accept", label: "Approve" },
          ],
        },
      );
    });

    const onFormCreated = Effect.fnUntraced(function* (form: NativeForm) {
      const target = requestTurn(form.sessionID);
      if (target === undefined) return;
      const { state } = target;
      const mapped = formQuestions(form);
      if ("questions" in mapped) {
        return yield* showRequest(
          form.sessionID,
          { type: "form", id: form.id, form },
          { type: "user_input_request", questions: mapped.questions },
        );
      }
      // Cancelling ends OpenCode's execution as a user stop, so the turn is
      // failed here with the reason and that stop's end is skipped.
      yield* Effect.logWarning("Declined an OpenCode form SSHCode cannot show.", {
        reason: mapped.unsupported,
      });
      const cancelled = yield* deliver(
        client.session.form.cancel({ sessionID: form.sessionID, formID: form.id }),
      );
      // The session that asked is the one blocked on the form and stopped by
      // its cancel: a subagent's own, whose parent reads its failed call and
      // goes on. A subagent's session has no Stop end to skip.
      const asker = threads.get(form.sessionID) ?? state;
      if (!cancelled) return yield* abandonRequest(asker, "form cancel failed");
      if (asker.subagent === undefined) markUnsettled(asker);
      yield* finishTurn(asker, {
        status: "failed",
        failure: makeProviderFailure({
          message: `OpenCode asked for ${mapped.unsupported}, which SSHCode can't show. The question was declined.`,
          class: "provider_error",
        }),
      });
    });

    /**
     * A permission ask or question form, from the stream or read back after a
     * reconnect: shown under the turn it blocks, or stopped when it is the run
     * a Stop left behind, which nothing answers.
     */
    const onAsked = Effect.fnUntraced(function* (
      asked:
        | { readonly type: "permission"; readonly request: Permission.Request }
        | { readonly type: "form"; readonly form: NativeForm },
    ) {
      const asking = asked.type === "permission" ? asked.request.sessionID : asked.form.sessionID;
      // A stray belongs to no turn: its request is refused, which ends its run.
      if (strays.has(asking)) {
        return yield* stopStaleRequest(
          asking,
          asked.type === "permission"
            ? { type: "permission", id: asked.request.id }
            : { type: "form", id: asked.form.id },
        );
      }
      const state = ownerOf(asking);
      if (state === undefined) return;
      const target = requestTurn(asking);
      if (target !== undefined && !target.turn.awaitingStart) {
        if (asked.type === "permission") return yield* onPermissionAsked(asked.request);
        return yield* onFormCreated(asked.form);
      }
      if (state.unsettled || state.active?.awaitingStart === true) {
        yield* stopStaleRequest(
          asking,
          asked.type === "permission"
            ? { type: "permission", id: asked.request.id }
            : { type: "form", id: asked.form.id },
        );
      }
    });

    const sessionOfEvent = (event: OpenCode2Client.OpenCode2StreamEvent) =>
      event.type === "unreadable.execution.ended" || event.type === "unreadable.execution.started"
        ? event.sessionID
        : event.type === "form.created"
          ? event.data.form.sessionID
          : "sessionID" in event.data && typeof event.data.sessionID === "string"
            ? event.data.sessionID
            : undefined;

    const executionEnd = (type: string) =>
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted";

    /** A `subagent` call's item, made when the model starts it. */
    const startCall = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      key: string,
      toolId: string,
    ) {
      const nativeId = `${turn.scope}${key}`;
      const nativeRef = `${turn.scope}${toolId}`;
      const call: SubagentCall = {
        toolId: key,
        nativeId,
        nativeRef,
        state,
        turn,
        ordinal: ordinalOf(turn, nativeId),
        startedAt: yield* DateTime.now,
        prompt: "",
        title: null,
        agent: undefined,
        model: null,
        background: false,
        stopped: false,
        run: undefined,
        answer: undefined,
        child: undefined,
        status: "running",
        result: null,
        completedAt: null,
      };
      turn.usedSubagents = true;
      state.calls.set(key, call);
      yield* emitSubagent(call);
    });

    /**
     * One event for a session's running turn: its text, tools, steps and end.
     * A `subagent` call is its item and child thread rather than a tool.
     */
    const onTurnEvent = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      event: OpenCode2Client.OpenCode2StreamEvent,
    ) {
      if (meterOpenCodeEvent(turn.generation, event, yield* DateTime.now)) {
        // A step ended: publish the turn's rate with it.
        const generation = generationSnapshot(turn.generation.meter);
        if (generation !== undefined) {
          turn.providerTurn = { ...turn.providerTurn, generation };
          yield* emitProviderTurn(turn, turn.providerTurn);
        }
      }
      if (turn.retry !== undefined && MODEL_ANSWER_EVENTS.has(event.type)) {
        yield* emitRetry(state, turn, "completed");
      }
      switch (event.type) {
        case "session.text.started":
        case "session.reasoning.started":
        case "session.text.delta":
        case "session.reasoning.delta":
        case "session.text.ended":
        case "session.reasoning.ended": {
          const data = event.data;
          if (turn.recoveredStreams?.has(data.assistantMessageID)) return;
          const kind = event.type.startsWith("session.text.") ? "text" : "reasoning";
          return yield* emitText(state, turn, data, kind, (text) =>
            "delta" in data ? text + data.delta : "text" in data ? data.text : text,
          );
        }
        case "session.tool.input.started": {
          // Its form is the item the user answers; the tool call would repeat it.
          if (event.data.name === "question") return;
          const { id, assistantMessageID, name } = event.data;
          const key = toolKey(assistantMessageID, id);
          // The same message can replay after a reconnect, including a settled
          // subagent whose call has already left state.calls.
          if (
            turn.tools.has(key) ||
            (name === "subagent" && turn.ordinals.has(`${turn.scope}${key}`))
          )
            return;
          turn.pendingInputs.set(key, { id, assistantMessageID });
          if (name === "subagent") return yield* startCall(state, turn, key, id);
          turn.tools.set(key, { id, name, input: {}, startedAt: yield* DateTime.now, open: true });
          return yield* emitTool(state, turn, key, "running");
        }
        case "session.tool.called": {
          const key = toolKey(event.data.assistantMessageID, event.data.id);
          turn.pendingInputs.delete(key);
          const call = state.calls.get(key);
          if (call !== undefined) {
            const { input } = event.data;
            call.prompt = stringField(input, "prompt") ?? call.prompt;
            call.title = stringField(input, "description") ?? call.title;
            call.agent = stringField(input, "agent");
            call.model = stringField(input, "model") ?? call.model;
            call.background = input["background"] === true;
            return yield* emitSubagent(call);
          }
          const tool = turn.tools.get(key);
          if (!tool?.open) return;
          tool.input = event.data.input;
          return yield* emitTool(state, turn, key, "running");
        }
        case "session.tool.progress": {
          const key = toolKey(event.data.assistantMessageID, event.data.id);
          turn.pendingInputs.delete(key);
          const call = state.calls.get(key);
          const childId = stringField(event.data.metadata, "sessionID");
          if (call !== undefined && childId !== undefined) yield* attachChild(call, childId);
          return;
        }
        case "session.tool.success": {
          const key = toolKey(event.data.assistantMessageID, event.data.id);
          turn.pendingInputs.delete(key);
          const call = state.calls.get(key);
          if (call !== undefined) {
            const childId = stringField(event.data.metadata, "sessionID");
            if (childId !== undefined) yield* attachChild(call, childId);
            // A background call returns at launch, and so does one that joined a
            // background run; the report settles it.
            if (event.data.metadata?.["status"] === "running") {
              if (call.background) return;
              call.background = true;
              return yield* emitSubagent(call);
            }
            return yield* settleCall(call, "completed", subagentOutput(textOf(event.data.content)));
          }
          const tool = turn.tools.get(key);
          const output = textOf(event.data.content);
          if (tool?.open && tool.name === "cancel")
            yield* settleCancellations(state, tool.input["ids"], output);
          if (tool !== undefined) tool.open = false;
          yield* emitTool(state, turn, key, "completed", {
            output,
            files: filesOf(event.data.content),
            metadata: event.data.metadata,
          });
          return;
        }
        case "session.tool.failed": {
          const key = toolKey(event.data.assistantMessageID, event.data.id);
          turn.pendingInputs.delete(key);
          const aborted = event.data.error.type === "aborted";
          const call = state.calls.get(key);
          // A refused call (unknown agent, the nesting limit) is a failed subagent.
          if (call !== undefined) {
            return yield* settleCall(
              call,
              aborted ? "interrupted" : "failed",
              event.data.error.message,
            );
          }
          const tool = turn.tools.get(key);
          if (tool !== undefined) tool.open = false;
          yield* emitTool(state, turn, key, aborted ? "interrupted" : "failed", {
            output: event.data.error.message,
            metadata: event.data.metadata,
          });
          return;
        }
        case "session.retry.scheduled": {
          const { attempt, at, error, assistantMessageID } = event.data;
          turn.recoveredStreams?.delete(assistantMessageID);
          // A retry can reuse the same block ordinals or open new ones. Neither
          // continues the unfinished blocks of the request it replaces.
          for (const open of turn.texts.values()) {
            if (open.block.assistantMessageID === assistantMessageID)
              yield* emitText(state, turn, open.block, open.kind, () => "", "cancelled");
          }
          for (const [id, pending] of turn.pendingInputs) {
            if (pending.assistantMessageID !== assistantMessageID) continue;
            turn.pendingInputs.delete(id);
            const call = state.calls.get(id);
            if (call !== undefined) yield* settleCall(call, "interrupted");
            else {
              yield* emitTool(state, turn, id, "interrupted");
              // This was only a draft. Keep its row, but let the retry reuse the id
              // whether it arrives on the live stream or in reconnect history.
              turn.tools.delete(id);
            }
          }
          const now = yield* DateTime.now;
          turn.retry = {
            failure: makeProviderFailure({
              message: error.message,
              code: error.type,
              class: "provider_error",
              retryable: true,
              statusCode: error.status,
            }),
            retry: {
              // OpenCode names the try it is about to make, so its first retry is attempt 2.
              attempt: Math.max(1, attempt - 1),
              maxAttempts: null,
              retryDelayMs: Math.max(0, at - DateTime.toEpochMillis(now)),
            },
            startedAt: turn.retry?.startedAt ?? now,
          };
          return yield* emitRetry(state, turn, "running");
        }
        // `/compact` and OpenCode's own compaction when the context fills
        // (`reason: "auto"`) both run inside a turn's execution.
        case "session.compaction.started":
          turn.compaction = {
            nativeId: `${turn.providerTurn.id}:compaction:${turn.compactions++}`,
            startedAt: yield* DateTime.now,
          };
          return yield* emitCompaction(state, turn, "running");
        case "session.compaction.ended":
          return yield* emitCompaction(state, turn, "completed", event.data.text);
        case "session.compaction.failed":
          return yield* emitCompaction(state, turn, "failed", event.data.error.message);
        case "session.step.ended":
        case "session.step.failed": {
          const { assistantMessageID, tokens } = event.data;
          if (tokens === undefined) return;
          return yield* countStep(turn, assistantMessageID, tokens, "event");
        }
        case "session.execution.started":
          // The execution that delivers steers the last one ended without.
          turn.server = client;
          turn.heldEnd = undefined;
          return;
        case "session.execution.succeeded":
          return yield* endExecution(state, turn, {
            status: turn.interrupted ? "interrupted" : "completed",
          });
        case "session.execution.interrupted":
          return yield* endExecution(state, turn, { status: "interrupted" });
        case "session.execution.failed":
          return yield* endExecution(state, turn, {
            status: "failed",
            failure: openCode2ProviderFailure(event.data.error),
          });
        default:
          return;
      }
    });

    /**
     * An execution OpenCode started on a thread's session with no turn of T3's
     * running: the parent's answer to a background subagent's report. It is
     * held for the continuation turn it asks for, or stopped when it only
     * reports subagents a Stop ended.
     */
    /**
     * Takes the reports an execution OpenCode started on its own delivers. When
     * they all report subagents a Stop ended, that execution only answers the
     * Stop, so it is stopped and `stopped` is true.
     */
    const takeReports = Effect.fnUntraced(function* (state: ThreadState) {
      const delivered = [...state.reports.values()];
      state.reports.clear();
      const stopped =
        delivered.length > 0 &&
        delivered.every((entry) => state.stoppedChildren.has(entry.sourceId));
      for (const entry of delivered) state.stoppedChildren.delete(entry.sourceId);
      if (stopped) {
        markUnsettled(state);
        yield* client.session
          .interrupt({ sessionID: Session.ID.make(state.sessionId) })
          .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
      }
      return { delivered, stopped };
    });

    const onWake = Effect.fnUntraced(function* (state: ThreadState) {
      const { delivered, stopped } = yield* takeReports(state);
      if (stopped) return;
      const route = state.providerThread.appThreadId;
      const wake: Wake = {
        // Only a thread's wake is offered a continuation; the ordinal is display metadata.
        messageId:
          route === null
            ? undefined
            : yield* idAllocator.allocate.message({ threadId: route, ordinal: 0 }),
        events: [],
        running: true,
        reports: delivered.map((entry) => entry.report),
        detail: delivered.length === 0 ? null : delivered.map((entry) => entry.text).join("\n\n"),
        dropped: false,
        after: delivered.at(-1)?.inboxId,
        first: delivered[0]?.inboxId,
        children: new Set(),
      };
      state.wakes.push(wake);
      yield* Effect.logInfo("OpenCode started a turn on its own; asking for a continuation.", {
        providerThreadId: state.providerThread.id,
      });
      yield* offerWake(state, wake);
    });

    /** OpenCode queues background shell and subagent results before delivering them. */
    const onReport = Effect.fnUntraced(function* (
      state: ThreadState,
      inboxId: string,
      payload: {
        readonly text: string;
        readonly description?: string | undefined;
        readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      },
    ) {
      if (stringField(payload.metadata, "source") === "shell") {
        state.reports.set(inboxId, {
          inboxId,
          sourceId: stringField(payload.metadata, "shellID") ?? inboxId,
          text: payload.text,
          report: {
            kind: "command",
            label: payload.description,
            outcome: reportOutcome(stringField(payload.metadata, "state")),
          },
        });
        return;
      }
      const childId = stringField(payload.metadata, "childID");
      if (stringField(payload.metadata, "source") !== "subagent" || childId === undefined) return;
      // A stray that reports has ended: no Stop needs to reach it.
      strays.delete(childId);
      const open = [...state.calls.values()].filter(
        (candidate) => candidate.child?.sessionId === childId,
      );
      const output = subagentOutput(payload.text);
      const started = open
        .flatMap((candidate) =>
          candidate.run === undefined ? [] : [{ call: candidate, run: candidate.run }],
        )
        .sort((a, b) => a.run - b.run);
      // The report names only the child, and reports arrive in order. So it belongs to the oldest
      // open run, unless that run ended with a different text: then its own report is lost.
      const next = started.find(
        (candidate) => candidate.call.answer === undefined || candidate.call.answer === output,
      );
      const written = next?.call.answer === output ? next.run : undefined;
      const call = written === undefined ? open[0] : next?.call;
      const calls =
        call?.run === undefined
          ? open.slice(0, 1)
          : open.filter((candidate) => candidate.run === call.run);
      const lost = started.flatMap((candidate) =>
        written !== undefined && candidate.run < written ? [candidate.call] : [],
      );
      const outcome = reportOutcome(stringField(payload.metadata, "state"));
      state.reports.set(inboxId, {
        inboxId,
        sourceId: childId,
        text: payload.text,
        report: {
          kind: "subagent",
          label: call?.title ?? stringField(payload.metadata, "description"),
          childThreadId: call?.child?.subagent?.appThread.id,
          outcome,
        },
      });
      // A stopped run reports "cancelled", so any other report after a later call is that call's.
      if (outcome !== "cancelled" && threads.get(childId)?.subagent?.call.stopped === false)
        state.stoppedChildren.delete(childId);
      const status = state.stoppedChildren.has(childId)
        ? "interrupted"
        : outcome === "failed"
          ? "failed"
          : outcome === "cancelled"
            ? "cancelled"
            : "completed";
      for (const each of lost) yield* settleCall(each, "completed", each.answer);
      for (const each of calls) yield* settleCall(each, status, output);
    });

    /**
     * The thread whose held execution an event belongs to: the thread's own
     * session, or a subagent session its held execution started.
     */
    const holderOf = (sessionId: string) => {
      const own = threads.get(sessionId);
      if (own !== undefined) return own.wakes.at(-1)?.running === true ? own : undefined;
      // A subagent a held execution started is named only when that execution replays.
      const parent = announced.get(sessionId)?.parentID;
      const holder = parent === undefined ? undefined : threads.get(parent);
      return holder !== undefined && holder.active === undefined && holder.wakes.length > 0
        ? holder
        : undefined;
    };

    const emitSteer = (
      steer: SteerInTurn,
      report: {
        readonly status: "pending" | "completed" | "cancelled";
        readonly unconfirmed?: true;
        readonly atPromptStart?: true;
      },
    ) =>
      emit({
        type: "steer.updated",
        driver: OPENCODE_PROVIDER,
        ...steer.sent,
        ...report,
      });

    /** OpenCode delivered or cancelled a steer of this turn's. False when it has no such steer. */
    const settleSteer = Effect.fnUntraced(function* (
      turn: ActiveTurn,
      inboxID: string,
      status: "completed" | "cancelled",
    ) {
      const steer = turn.steers.get(inboxID);
      if (steer === undefined) return false;
      turn.steers.delete(inboxID);
      turn.settledInbox.add(inboxID);
      if (steer.waiting) {
        yield* emitSteer(steer, {
          status,
          ...(status === "completed" ? { atPromptStart: true } : {}),
        });
      }
      return true;
    });

    /**
     * Ends the turn with its execution, unless a steer sent into it is still
     * undelivered: OpenCode then starts another execution for it, which the
     * turn owns too. A Stop leaves steers undelivered and starts nothing, and
     * so does a server that died: those stay unread for the chat to handle.
     */
    const endExecution = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      end: TurnTerminal,
      serverDied = false,
    ) {
      // This turn joined an execution OpenCode ran on its own, and that one ended before the turn
      // sent its prompt. The prompt still goes out and starts the next one.
      if (turn.unsent && end.status !== "interrupted") return;
      if (end.status === "completed" && turn.steers.size > 0) {
        turn.heldEnd = end;
        return;
      }
      // OpenCode answers these in an execution of their own, after the failed one.
      if (end.status === "failed" && !serverDied) {
        for (const steer of turn.steers.values()) {
          if (!steer.waiting) continue;
          yield* emitSteer(steer, { status: "completed", unconfirmed: true });
        }
      }
      yield* finishTurn(state, end);
    });

    const sentBeforeRestart = (steer: SteerInTurn) =>
      steer.server !== undefined && steer.server !== client;

    /** Ends a held turn when no pending steer can start another execution. */
    const endIfSettled = (state: ThreadState, turn: ActiveTurn) =>
      turn.heldEnd !== undefined &&
      (turn.steers.size === 0 ||
        (turn.heldEnd.status === "interrupted" &&
          turn.server !== client &&
          Array.from(turn.steers.values()).every(sentBeforeRestart)))
        ? finishTurn(state, turn.heldEnd)
        : Effect.void;

    const showNotice = Effect.fnUntraced(function* (
      state: ThreadState,
      turn: ActiveTurn,
      id: string,
      message: string,
    ) {
      const time = yield* DateTime.now;
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(state, turn, id, "completed", time, time, time),
          nodeId: turn.input.rootNodeId,
          type: "system_notice",
          message,
        },
      });
    });

    /** Puts failed servers and plugins not told yet into the running turn, or else the next one. */
    const showStartProblems = Effect.fnUntraced(function* (state: ThreadState) {
      const turn = state.active;
      if (turn === undefined) return;
      for (const [name, failure] of state.startProblems) {
        if (failure.shown) continue;
        failure.shown = true;
        const id = `start-problem:${turn.providerTurn.id}:${name}`;
        yield* showNotice(state, turn, id, failure.message);
      }
    });

    /** OpenCode connects servers on its own time and only says that a status changed. */
    const checkUserMcp = (state: ThreadState, mcp: ThreadState["userMcp"][number]) =>
      client.mcp.list({ location: { directory: mcp.directory } }).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.flatMap(({ data }) => {
          const status = data.find((entry) => entry.name === mcp.name)?.status;
          if (status?.status === "connected") state.startProblems.delete(mcp.name);
          if (status?.status !== "failed" && status?.status !== "needs_auth") return Effect.void;
          if (state.startProblems.has(mcp.name)) return Effect.void;
          state.startProblems.set(mcp.name, {
            message: mcpFailureNotice({
              name: mcp.server,
              error: status.error,
              needsSignIn: status.status === "needs_auth",
            }),
            shown: false,
          });
          return lock.withPermit(showStartProblems(state));
        }),
        Effect.ignore({ log: true }),
      );

    const toldPlugins = new Set<string>();
    /** OpenCode loads the user's plugins on its own time, and names a broken one only in its log. */
    const checkPlugins = (directory: string) =>
      client.plugin.list({ location: { directory } }).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.flatMap(({ data }) => {
          const here = [...threads.values()].filter(
            (state) => directoryKey(state.directory) === directoryKey(directory),
          );
          const state = here.find(({ active }) => active !== undefined) ?? here[0];
          if (state === undefined) return Effect.void;
          for (const plugin of data) {
            if (plugin.state.status !== "failed") continue;
            const message = pluginFailureNotice(plugin, plugin.state);
            if (toldPlugins.has(message)) continue;
            toldPlugins.add(message);
            state.startProblems.set(message, { message, shown: false });
          }
          return lock.withPermit(showStartProblems(state));
        }),
        Effect.ignore({ log: true }),
      );

    const handleEvent = Effect.fnUntraced(function* (event: OpenCode2Client.OpenCode2StreamEvent) {
      if (event.type === "plugin.updated") {
        if (event.location !== undefined)
          yield* Effect.forkIn(checkPlugins(event.location.directory), sessionScope);
        return;
      }
      if (event.type === "mcp.status.changed") {
        for (const state of threads.values()) {
          if (state.mcp?.name === event.data.server) state.mcp.statusChanged = true;
          const mcp = state.userMcp.find(({ name }) => name === event.data.server);
          if (mcp !== undefined) yield* Effect.forkIn(checkUserMcp(state, mcp), sessionScope);
        }
        return;
      }
      if (event.type === "model.updated") {
        const target = event.location?.directory;
        if (target === undefined) {
          for (const directory of modelDirectories.values()) {
            yield* startModelRefresh(directory, true);
          }
        } else {
          const directory = modelDirectories.get(directoryKey(target));
          if (directory !== undefined) yield* startModelRefresh(directory, true);
        }
        return;
      }
      const sessionId = sessionOfEvent(event);
      // `revert.clear` wakes the session into an empty execution of its own
      // (2.0.18's `Session.revert.clear` ends with a wake). It is no run of
      // T3's, and no follow-up to a subagent either.
      const cleared = sessionId === undefined ? undefined : clearing.get(sessionId);
      if (cleared !== undefined) {
        if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
          return yield* Deferred.succeed(cleared, undefined);
        }
        if (
          event.type === "session.execution.started" ||
          event.type === "unreadable.execution.started"
        ) {
          return;
        }
      }
      if (sessionId !== undefined) {
        if (
          event.type === "session.execution.started" ||
          event.type === "unreadable.execution.started"
        ) {
          // A session runs one execution at a time, each opening with `started`
          // on this ordered stream. Once the run `unsettled` waits on has
          // started, a later start means that run is over: an end not seen by
          // now was lost with a dropped stream, and the next end is this
          // execution's own. A run not yet started when it was marked starts here.
          const state = threads.get(sessionId);
          if (state) state.executionStarts++;
          if (state?.unsettled === true) {
            if (state.unsettledStarted) state.unsettled = false;
            else state.unsettledStarted = true;
          }
          busy.add(sessionId);
          const commandStart = commandStarts.get(sessionId);
          if (commandStart !== undefined) yield* Deferred.succeed(commandStart, undefined);
        } else if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
          busy.delete(sessionId);
        }
      }
      // A subagent's session: named on its parent's `subagent` call just after.
      if (event.type === "session.created" && event.data.parentID !== undefined) {
        // A stray's subagent is a stray too: no call of the thread's names it.
        const strayCaller = strays.get(event.data.parentID);
        if (strayCaller !== undefined) {
          strays.set(event.data.sessionID, strayCaller);
          return;
        }
        const owner = ownerOf(event.data.parentID);
        if (owner !== undefined) {
          childOwners.set(event.data.sessionID, owner);
          announced.set(event.data.sessionID, event.data);
          yield* instructChild(owner, event.data.sessionID);
          holderOf(event.data.parentID)?.wakes.at(-1)?.children.add(event.data.sessionID);
        }
        return;
      }
      // What a held execution does, and what the subagents it starts do,
      // waits for the turn that takes it.
      const holder = sessionId === undefined ? undefined : holderOf(sessionId);
      const held = holder?.wakes.at(-1);
      if (holder !== undefined && held !== undefined) {
        held.events.push(event);
        if (
          sessionId === holder.sessionId &&
          (event.type === "unreadable.execution.ended" || executionEnd(event.type))
        ) {
          held.running = false;
        }
        return;
      }
      return yield* route(event, sessionId);
    });

    const reportGoal = Effect.fnUntraced(function* (state: ThreadState, reported: unknown) {
      const goal = goalOf(reported);
      const shown = state.providerThread.goal ?? null;
      if (goal === undefined) return;
      state.goalRead = "reported";
      if (
        shown?.status === goal?.status &&
        shown?.objective === goal?.objective &&
        shown?.checks === goal?.checks &&
        shown?.lastCheck === goal?.lastCheck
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
        ...(state.active === undefined ? { sessionScoped: true } : {}),
      });
    });

    /** A server that started anew paused its goals before SSHCode could hear of it. */
    const readGoal = Effect.fnUntraced(function* (state: ThreadState) {
      if (state.goalRead !== "needed" || threads.get(state.sessionId) !== state) return;
      state.goalRead = "reading";
      yield* client
        .rpc(goalRpc)
        .get({ sessionID: state.sessionId }, { location: { directory: state.directory } })
        .pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.flatMap((goal) =>
            lock.withPermit(
              Effect.suspend(() =>
                state.goalRead === "reading" && threads.get(state.sessionId) === state
                  ? reportGoal(state, goal)
                  : Effect.void,
              ),
            ),
          ),
          Effect.ignore({ log: true }),
        );
      // A failed or unreadable snapshot can be tried on the next resume.
      if (state.goalRead === "reading") state.goalRead = "needed";
    });

    /**
     * Handles one event for its session, as the turn running there sees it.
     * `held` is set for a held execution's events as its turn replays them.
     */
    const route = Effect.fnUntraced(function* (
      event: OpenCode2Client.OpenCode2StreamEvent,
      sessionId: string | undefined,
      held = false,
    ) {
      // The end of the run a timed-out Stop left behind; no turn is its own.
      // A held execution's end is its own: any such run was over, or was this
      // execution, before it started.
      const ended =
        !held && (event.type === "unreadable.execution.ended" || executionEnd(event.type))
          ? threads.get(sessionId ?? "")
          : undefined;
      if (ended?.unsettled === true) {
        ended.unsettled = false;
        return;
      }
      // Marks where a running turn's own execution begins; it never ends one.
      // With no turn running it is a subagent's or a follow-up's start, below.
      if (event.type === "unreadable.execution.started") {
        const turn = threads.get(event.sessionID)?.active;
        if (turn !== undefined) {
          turn.awaitingStart = false;
          turn.server = client;
          turn.heldEnd = undefined;
          return;
        }
      }
      if (event.type === "unreadable.execution.ended") {
        const state = threads.get(event.sessionID);
        const turn = state?.active;
        if (state === undefined || turn === undefined || turn.awaitingStart) return;
        return yield* endExecution(
          state,
          turn,
          event.executionType === "session.execution.succeeded"
            ? { status: turn.interrupted ? "interrupted" : "completed" }
            : event.executionType === "session.execution.interrupted"
              ? { status: "interrupted" }
              : {
                  status: "failed",
                  failure: makeProviderFailure({
                    message:
                      "OpenCode ended the turn with an error SSHCode could not read. Try again; if it happens again, update OpenCode in Settings › Providers.",
                    class: "provider_error",
                  }),
                },
        );
      }
      if (event.type === "permission.asked") {
        return yield* onAsked({ type: "permission", request: event.data });
      }
      if (event.type === "form.created")
        return yield* onAsked({ type: "form", form: event.data.form });
      // Answered in another OpenCode client, or dropped by OpenCode: a reject
      // it sends on its own (a Stop, or another reject in the same session)
      // cancels the request. T3's own answers are settled where they are sent.
      if (
        event.type === "permission.replied" ||
        event.type === "form.replied" ||
        event.type === "form.cancelled"
      ) {
        const nativeId = event.type === "permission.replied" ? event.data.requestID : event.data.id;
        const entry = [...pending.values()].find((candidate) => candidate.native.id === nativeId);
        if (entry === undefined || entry.answering) return;
        const answered =
          event.type === "form.replied" ||
          (event.type === "permission.replied" && event.data.reply !== "reject");
        return yield* settleRequest(entry, answered ? "resolved" : "cancelled");
      }
      if (sessionId === undefined) return;
      const state = threads.get(sessionId);
      if (state === undefined) return;
      if (event.type === GOAL_CHANGED) return yield* reportGoal(state, event.data.goal);
      // A slash command that names an agent leaves the session on it.
      if (event.type === "session.agent.selected") state.agent = event.data.agent;
      if (event.type === "session.model.selected" || event.type === "session.step.started") {
        if (event.type === "session.model.selected") state.model = event.data.model;
        const providerThread = withReportedModel(state.providerThread, event.data.model);
        if (providerThread !== state.providerThread) {
          state.providerThread = { ...providerThread, updatedAt: yield* DateTime.now };
          yield* emit({
            type: "provider_thread.updated",
            driver,
            providerThread: state.providerThread,
          });
        }
        const model = `${event.data.model.providerID}/${event.data.model.id}`;
        for (const call of callsAttachedTo(state)) {
          if (call.model === model) continue;
          call.model = model;
          yield* emitSubagent(call);
        }
      }
      if (
        event.type === "session.inbox.enqueued" &&
        state.subagent !== undefined &&
        state.active === undefined
      ) {
        state.subagent.queued ??= event.data.inboxID;
      }
      if (event.type === "session.inbox.enqueued" && event.data.item.type === "synthetic") {
        return yield* onReport(state, event.data.inboxID, event.data.item.payload);
      }
      // Cancelled, or delivered into a turn already running: no wake reports it.
      // A steer of the running turn's is settled the same way.
      if (event.type === "session.inbox.cancelled" || event.type === "session.inbox.delivered") {
        const report = state.reports.get(event.data.inboxID);
        state.reports.delete(event.data.inboxID);
        const turn = state.active;
        if (
          turn !== undefined &&
          (yield* settleSteer(
            turn,
            event.data.inboxID,
            event.type === "session.inbox.delivered" ? "completed" : "cancelled",
          ))
        ) {
          // A cancelled steer may leave a held turn nothing to wait for.
          if (event.type === "session.inbox.cancelled") yield* endIfSettled(state, turn);
        } else if (
          event.type === "session.inbox.delivered" &&
          report !== undefined &&
          turn !== undefined
        ) {
          yield* emitDeliveredReport(state, turn, event.data.inboxID, report.report);
        }
        return;
      }
      // A subagent's later prompts (a resumed subagent) open its next turn's message.
      if (
        event.type === "session.inbox.enqueued" &&
        event.data.item.type === "user" &&
        state.subagent !== undefined &&
        state.subagent.prompt === undefined &&
        state.active === undefined
      ) {
        state.subagent.prompt = event.data.item.payload.text;
        return;
      }
      const started =
        event.type === "session.execution.started" || event.type === "unreadable.execution.started";
      // Each execution of a subagent's session is a turn on its child thread,
      // unless it only answers the reports of nested subagents a Stop ended.
      if (state.subagent !== undefined && state.active === undefined && started) {
        if ((yield* takeReports(state)).stopped) {
          state.subagent.queued = undefined;
          return;
        }
        return yield* startChildTurn(state);
      }
      const turn = state.active;
      if (turn === undefined) {
        // OpenCode started the thread's session on its own.
        if (started && state.subagent === undefined) return yield* onWake(state);
        return;
      }
      // A session runs one execution at a time, and each opens with `started`
      // on this ordered stream, so what comes before it is the stopped run's.
      if (turn.awaitingStart) {
        if (event.type === "session.execution.started") turn.awaitingStart = false;
        return;
      }
      return yield* onTurnEvent(state, turn, event);
    });

    // The stream is the only terminal signal, and it is volatile: events sent
    // while it is down are gone, and a restarted server never ends the
    // execution it lost. So a lost stream reconnects, then reconciles each
    // running turn from the server's own state (see `reconcile`). Only when
    // reconnecting keeps failing are the turns failed and the session broken,
    // so T3 reopens it. Set first, so a turn starting meanwhile waits or refuses.
    let streamFailure: string | undefined;
    let reconnected = yield* Deferred.make<void>();
    // Wait outside the session gate so a reconnect doesn't hold up a rollback or fork.
    const waitForStream = Effect.gen(function* () {
      if (streamFailure !== undefined) {
        yield* Deferred.await(reconnected).pipe(Effect.timeout(RECONNECT_WAIT), Effect.ignore);
      }
      if (streamFailure !== undefined) {
        return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
          driver,
          providerSessionId: input.providerSessionId,
          cause: streamFailure,
        });
      }
    });
    const failAll = Effect.fnUntraced(function* (message: string) {
      streamFailure = message;
      yield* Deferred.succeed(reconnected, undefined);
      for (const state of threads.values()) {
        const failure = makeProviderFailure({ message, class: "transport_error" });
        yield* finishTurn(state, { status: "failed", failure }, "broken");
      }
      // Nothing can report a background subagent's end any more.
      for (const state of threads.values()) {
        for (const call of runningCalls(state)) yield* settleCall(call, "failed");
        for (const wake of state.wakes.splice(0)) wake.dropped = true;
        state.reports.clear();
      }
      yield* setSessionStatus("error", message);
      yield* Queue.end(events);
    });
    /**
     * Emits what a running turn missed while the stream was down, from the
     * session's history since the turn began: text, reasoning and tools, each
     * under the same native id its live events would have used, so nothing
     * already shown is duplicated. A turn begins at its prompt, whose id T3
     * chose (`nativeTurnRef`), or after `before` for a `/name` command or a
     * continuation.
     * Returns how that history says the turn's execution ended: the `idle` item
     * OpenCode appends after each one, or undefined when there is none after
     * the turn's start.
     */
    const backfill = Effect.fnUntraced(function* (sessionId: string, state: ThreadState) {
      const turn = state.active;
      if (turn === undefined) return undefined;
      const promptId = promptOf(turn.providerTurn);
      const { before } = turn;
      if (promptId === undefined && before === undefined) return undefined;
      const start = before !== undefined ? before : promptId;
      const read = yield* OpenCode2Client.paginate(
        { sessionID: Session.ID.make(sessionId), order: "desc" as const, limit: 50 },
        client.message.list,
      ).pipe(
        Stream.takeUntil((message) => message.id === start),
        Stream.runCollect,
        Effect.catchTags({ SessionNotFoundError: () => Effect.succeed(null) }),
      );
      return yield* lock.withPermit(
        Effect.gen(function* () {
          if (state.active !== turn) return undefined;
          if (read === null) return { outcome: "missing" as const };
          // Without this turn's start in history, all retrieved turns are older.
          const found = start === null || read.at(-1)?.id === start;
          if (!found) return undefined;
          const recent = before !== undefined && before !== null ? read.slice(0, -1) : read;
          for (const message of recent) {
            if (message.type === "user") yield* settleSteer(turn, message.id, "completed");
          }
          const idle = recent.find((message) => message.type === "idle");
          for (const message of recent.toReversed()) {
            if (message.type !== "assistant" || state.active !== turn) continue;
            if (message.time.streamed !== undefined) {
              (turn.recoveredStreams ??= new Set()).add(message.id);
            }
            const ordinals = { text: 0, reasoning: 0 };
            for (const [index, part] of message.content.entries()) {
              if (part.type === "text" || part.type === "reasoning") {
                const block = { assistantMessageID: message.id, ordinal: ordinals[part.type]++ };
                const shown = turn.completedBlocks.get(
                  `${message.id}:${part.type}:${block.ordinal}`,
                );
                if (shown !== undefined && (part.text === "" || part.text === shown)) continue;
                // OpenCode saves a block's text only when the block ends, and several can be open at
                // once, so one without saved text stays open and keeps the text that already arrived.
                const open =
                  part.text === "" ||
                  (message.time.streamed === undefined && index === message.content.length - 1);
                yield* emitText(
                  state,
                  turn,
                  block,
                  part.type,
                  (text) => (open && !part.text.startsWith(text) ? text : part.text),
                  open ? "running" : "completed",
                );
                continue;
              }
              if (part.type !== "tool") continue;
              if (part.name === "question") continue;
              const key = toolKey(message.id, part.id);
              if (turn.tools.get(key)?.open === false) continue;
              // Settled subagents leave the call map but keep their ordinal.
              if (
                part.name === "subagent" &&
                turn.ordinals.has(`${turn.scope}${key}`) &&
                !state.calls.has(key)
              )
                continue;
              turn.pendingInputs.delete(key);
              if (!turn.tools.has(key)) {
                turn.tools.set(key, {
                  id: part.id,
                  name: part.name,
                  input: {},
                  startedAt: yield* DateTime.now,
                  open: true,
                });
              }
              const tool = turn.tools.get(key)!;
              if (typeof part.state.input === "object" && part.state.input !== null) {
                tool.input = part.state.input as Record<string, unknown>;
              }
              if (part.state.status === "completed") {
                const output = textOf(part.state.content);
                if (tool.open && tool.name === "cancel")
                  yield* settleCancellations(state, tool.input["ids"], output);
                tool.open = false;
                yield* emitTool(state, turn, key, "completed", {
                  output,
                  files: filesOf(part.state.content),
                  metadata: part.state.metadata,
                });
              } else if (part.state.status === "error") {
                const aborted = part.state.error.type === "aborted";
                tool.open = false;
                yield* emitTool(state, turn, key, aborted ? "interrupted" : "failed", {
                  output: part.state.error.message,
                  metadata: part.state.metadata,
                });
              } else {
                tool.open = true;
                yield* emitTool(state, turn, key, "running");
              }
            }
            if (message.tokens !== undefined)
              yield* countStep(turn, message.id, message.tokens, "history");
          }
          if (idle === undefined) return undefined;
          // The session history is newest first. An earlier success cannot answer a later steer.
          const latest = recent.find(
            (message) =>
              message.type === "idle" || message.type === "user" || message.type === "assistant",
          );
          return { outcome: idle.outcome, error: idle.error, moreAfterIdle: latest !== idle };
        }),
      );
    });

    /**
     * Settles each thread turn that was running when the stream dropped, from
     * the server: a session still running keeps its turn (its next events
     * arrive on the new stream); one that stopped ends the turn with the
     * outcome of the `idle` item after the turn's start. A restarted server
     * writes no such item for the execution it lost, and `session.outcome` is
     * still the previous execution's, so no `idle` means the server lost the
     * turn. A thread's own turn then fails with that reason, unless the user
     * had stopped it, and a subagent's ends as interrupted. A continuation turn
     * is settled the same way, from the report its execution answers. A turn still holding for an undelivered steer only
     * ends once the session is idle. Permission asks and question forms are
     * read back from every session still running, so a run that asked during
     * the gap can be answered.
     *
     * What the stream carried outside a turn is not read back: a background
     * subagent's report, a follow-up OpenCode started on its own, or one held
     * for its continuation turn. So background work is settled, not resumed: a
     * subagent whose session stopped ends as interrupted, and a thread's held
     * follow-ups and queued reports are dropped, so nothing waits on an event
     * that already went by.
     */
    const reconcile = Effect.gen(function* () {
      // A subagent's turn ends before the turn that waits on it, so the
      // deepest sessions are read back first.
      const running = [...threads]
        .filter(([, state]) => state.active !== undefined)
        .toSorted(([left], [right]) => callsAbove(right).length - callsAbove(left).length);
      const background = [...threads.values()].filter(
        (state) => state.subagent === undefined && hasBackground(state),
      );
      const marked = [...threads.values()].some((state) => state.unsettled);
      if (
        running.length === 0 &&
        background.length === 0 &&
        busy.size === 0 &&
        !marked &&
        strays.size === 0
      ) {
        return;
      }
      const active = { ...(yield* client.session.active()) };
      for (const sessionId of busy) if (!(sessionId in active)) busy.delete(sessionId);
      for (const state of threads.values()) {
        if (state.unsettled && !(state.sessionId in active)) state.unsettledStarted = true;
      }
      for (const childId of strays.keys()) if (!(childId in active)) strays.delete(childId);
      for (const [sessionId, state] of running) {
        const turn = state.active;
        if (turn === undefined) continue;
        const ended = yield* backfill(sessionId, state);
        if (ended?.outcome === "missing") {
          delete active[Session.ID.make(sessionId)];
          busy.delete(sessionId);
        }
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (state.active !== turn) return;
            if (sessionId in active) {
              turn.server = client;
              turn.heldEnd = undefined;
              return;
            }
            if (ended?.outcome === "missing") {
              return yield* finishTurn(state, { status: "interrupted" }, "broken");
            }
            if (
              ended?.outcome === "succeeded" &&
              !turn.unsent &&
              !connection.external &&
              turn.server !== client &&
              (ended.moreAfterIdle || Array.from(turn.steers.values()).some(sentBeforeRestart))
            ) {
              // A replacement never starts on its own for an old inbox entry. A new steer
              // can still start an execution that reads both, even while we read history.
              turn.heldEnd = { status: "interrupted" };
              return yield* endIfSettled(state, turn);
            }
            const serverDied =
              ended === undefined && !turn.interrupted && state.subagent === undefined;
            const terminal: TurnTerminal =
              ended?.outcome === "succeeded"
                ? { status: turn.interrupted ? "interrupted" : "completed" }
                : ended?.outcome === "failed"
                  ? {
                      status: "failed",
                      failure:
                        ended.error === undefined
                          ? makeProviderFailure({
                              message:
                                "OpenCode ended the turn with an error while SSHCode was reconnecting.",
                              class: "provider_error",
                            })
                          : openCode2ProviderFailure(ended.error),
                    }
                  : serverDied
                    ? {
                        status: "failed",
                        failure: makeProviderFailure({
                          message:
                            "OpenCode’s server stopped before it finished this turn. Send a message to continue.",
                          class: "transport_error",
                        }),
                      }
                    : { status: "interrupted" };
            yield* endExecution(state, turn, terminal, serverDied);
          }),
        );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const state of background) {
            for (const call of runningCalls(state)) {
              const child = call.child?.sessionId;
              if (child === undefined || !(child in active)) {
                yield* settleCall(call, "interrupted", LOST_BACKGROUND);
              }
            }
            const sessions = sessionsOf(state);
            for (const session of sessions) {
              discardWakes(session, session.wakes.splice(0));
              session.reports.clear();
            }
            for (const session of sessions.toReversed()) yield* syncRoster(session);
          }
          // Stopped off the lock this reconcile holds; one still running waits for a Stop.
          for (const thread of new Set([...strays.values()].map(rootOf))) {
            yield* Effect.forkIn(stopStrays(thread), sessionScope);
          }
        }),
      );
      const listed = new Map<string, Set<string>>();
      for (const sessionId of Object.keys(active)) {
        const owner = ownerOf(sessionId);
        if (owner === undefined) continue;
        const turn = requestTurn(sessionId)?.turn;
        // Replies may settle during these reads; an older snapshot must not ask again.
        const known = new Set([...pending.values()].map((entry) => entry.native.id));
        const sessionID = Session.ID.make(sessionId);
        const [permissions, forms] = yield* Effect.all([
          client.permission.list({ sessionID }),
          client.session.form.list({ sessionID }),
        ]);
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (ownerOf(sessionId) !== owner || requestTurn(sessionId)?.turn !== turn) return;
            listed.set(sessionId, new Set([...permissions, ...forms].map((request) => request.id)));
            const shown = new Set([...pending.values()].map((entry) => entry.native.id));
            for (const request of permissions) {
              if (!shown.has(request.id) && !known.has(request.id))
                yield* onAsked({ type: "permission", request });
            }
            for (const form of forms) {
              if (!shown.has(form.id) && !known.has(form.id))
                yield* onAsked({ type: "form", form });
            }
          }),
        );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const entry of Array.from(pending.values())) {
            if (listed.get(entry.sessionId)?.has(entry.native.id) !== true) {
              yield* settleRequest(entry, "cancelled");
            }
          }
        }),
      );
    });

    /**
     * Subscribes again, on a restarted server if the old one is gone, and
     * reconciles. The attempt limit applies when borrowing a replacement.
     */
    const reconnect = Effect.gen(function* () {
      // Returned on any failure, including the interrupt a closing session
      // sends a reconnect still in flight, so a spawned server can idle-stop.
      const scope = yield* Scope.make();
      const { next, stream } = yield* Effect.gen(function* () {
        const next = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        const events = next.events.pipe(Effect.provideService(Scope.Scope, scope));
        return { next, stream: yield* whileAlive(next.processExit, events) };
      }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      const previous = currentScope;
      connection = next;
      client = next.client;
      currentScope = scope;
      yield* Scope.close(previous, Exit.void);
      // A restarted server forgot T3's MCP servers; the next turn adds them again.
      // The user's stay tracked for removal: a server that only dropped its stream still holds them.
      for (const state of threads.values()) state.mcp = undefined;
      // An external server keeps the previous read deadline. A borrowed process
      // can keep its in-flight turns alive until it answers or exits.
      yield* next.processExit === undefined
        ? reconcile.pipe(Effect.timeout(RECONCILE_TIMEOUT))
        : whileAlive(next.processExit, reconcile);
      return stream;
    }).pipe(
      // Borrows and process exits stay bounded; only a live owned process is waited on above.
      Effect.retry({
        times: RECONNECT_ATTEMPTS - 1,
        schedule: Schedule.spaced(RECONNECT_DELAY),
        ...(connection.processExit === undefined
          ? {}
          : { while: (error: unknown) => !isPermanentRecoveryError(error) }),
      }),
    );

    let currentScope = initial.scope;
    // The borrow in use when the session closes is returned with it, so a
    // spawned server can still reach its idle shutdown.
    yield* Effect.addFinalizer(() => Scope.close(currentScope, Exit.void));
    const follow = (
      stream: Stream.Stream<OpenCode2Client.OpenCode2StreamEvent, unknown>,
    ): Effect.Effect<void> =>
      stream.pipe(
        Stream.runForEach((event) => lock.withPermit(handleEvent(event))),
        Effect.exit,
        Effect.flatMap(() =>
          Effect.gen(function* () {
            streamFailure = "The OpenCode event stream was lost. Reconnecting.";
            yield* Effect.logWarning("Lost the OpenCode event stream; reconnecting.");
            // The last failure is kept for the log: it can carry the server's
            // URL or response text, so only its tag is annotated and the full
            // failure stays in the log's cause.
            const next = yield* reconnect.pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning(
                  "Could not reconnect to the OpenCode event stream; failing the session.",
                  cause,
                ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
              ),
              Effect.option,
            );
            if (next._tag === "None") {
              return yield* lock.withPermit(
                failAll("The OpenCode event stream was lost and could not reconnect."),
              );
            }
            streamFailure = undefined;
            const done = reconnected;
            reconnected = yield* Deferred.make<void>();
            yield* Deferred.succeed(done, undefined);
            return yield* follow(next.value);
          }),
        ),
      );
    // Subscribed before any session or prompt call, so no event of theirs is missed.
    yield* follow(
      yield* connection.events.pipe(Effect.provideService(Scope.Scope, currentScope)),
    ).pipe(Effect.forkScoped);

    // A server T3 did not start keeps running after T3 stops, so stop the turns
    // it would otherwise finish unseen. A spawned server stops with its owner.
    if (connection.external) {
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...threads].filter(([, state]) => state.active !== undefined),
          ([sessionId]) =>
            client.session
              .interrupt({ sessionID: Session.ID.make(sessionId) })
              .pipe(Effect.timeout("1 second"), Effect.ignore({ log: true })),
          { concurrency: 8, discard: true },
        ),
      );
    }

    yield* readModels(session.cwd);

    // Each agent's own path allows, by the directory they were listed for.
    const agentRules = new Map<string, ReadonlyMap<string, ReadonlyArray<Rule>>>();
    const pathsFor = Effect.fnUntraced(function* (
      directory: string,
      agents: ReadonlyArray<string>,
    ) {
      let known = agentRules.get(directory);
      if (known === undefined) {
        // A fresh server lists no agents for its first moments, like its models.
        const listed = yield* client.agent.list({ location: { directory } }).pipe(
          Effect.repeat({
            until: (list) => list.data.length > 0,
            schedule: Schedule.spaced("250 millis"),
          }),
          Effect.timeout("5 seconds"),
          // The failure can carry the server's URL or response text, so only its
          // tag is annotated; the full failure stays in the log's cause.
          Effect.tapCause((cause) =>
            Effect.logWarning(
              "Could not list OpenCode agents; their path rules are skipped.",
              cause,
            ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
          ),
          Effect.option,
        );
        if (listed._tag === "None") return [];
        known = new Map(
          listed.value.data.map((agent) => [agent.id, agentPaths(agent.permissions)]),
        );
        agentRules.set(directory, known);
      }
      const paths = new Map<string, Rule>();
      for (const agent of agents) {
        for (const entry of known.get(agent) ?? []) {
          paths.set(`${entry.action}\u0000${entry.resource}`, entry);
        }
      }
      return [...paths.values()];
    });

    /**
     * The rules a thread's session runs `policy` with. Full access allows
     * every path already, so the agent's own path rules are read only for the
     * modes that narrow it.
     */
    const rulesFor = Effect.fnUntraced(function* (
      thread: Pick<ThreadState, "directory" | "agent" | "grants">,
      policy: RulesPolicy,
      appThreadId: string | null,
      registered: ReadonlyArray<{ readonly name: string }> = [],
    ) {
      const plan = policy.interactionMode === "plan";
      const paths =
        policy.runtimeMode === "full-access" && !plan
          ? []
          : yield* pathsFor(thread.directory, plan ? [thread.agent, "plan"] : [thread.agent]);
      const tools =
        appThreadId === null
          ? undefined
          : (yield* mcpSessions.read(ThreadId.make(appThreadId)))?.tools;
      const servers = connection.external ? [] : (tools?.servers ?? []);
      const prefix =
        appThreadId === null || servers.length === 0
          ? undefined
          : yield* userMcpPrefixFor(appThreadId);
      const mcpServers =
        prefix === undefined ? [] : servers.map((server) => `${prefix}-${server.name}`);
      return sessionRules(
        policy,
        paths,
        policy.runtimeMode === "full-access" ? [] : thread.grants,
        appThreadId === null ? null : yield* mcpServerNameFor(appThreadId),
        {
          mcpServers,
          staleMcpServers: registered
            .map((mcp) => mcp.name)
            .filter((name) => !mcpServers.includes(name)),
          disabledSkills: tools?.disabledSkills ?? [],
        },
      );
    });

    /** Writes the session's rules for `policy` when they differ from what it has. */
    const writeRules = Effect.fnUntraced(function* (state: ThreadState, policy: RulesPolicy) {
      // A subagent's session may use its thread's SSHCode server, the root's.
      const root = rootOf(state);
      const rules = yield* rulesFor(state, policy, root.providerThread.appThreadId, root.userMcp);
      if (!sameRules(state.rules, rules)) {
        yield* client.session.update({
          sessionID: Session.ID.make(state.sessionId),
          permissions: rules,
        });
        state.rules = rules;
      }
      state.policy = policy;
    });

    /** Names the session after its thread when they differ. */
    const writeTitle = Effect.fnUntraced(function* (state: ThreadState, title: string) {
      const next = title.trim();
      // An empty title asks OpenCode to generate one.
      if (next === "" || next === state.title) return;
      yield* client.session.update({ sessionID: Session.ID.make(state.sessionId), title: next });
      state.title = next;
    });

    const register = (
      providerThread: OrchestrationV2ProviderThread,
      native: {
        readonly id: string;
        readonly model?: ModelRef | undefined;
        readonly agent?: string | undefined;
        readonly title?: string | undefined;
        readonly permissions?: ReadonlyArray<Rule> | undefined;
      },
      directory: string,
    ) => {
      providerThread = withReportedModel(providerThread, native.model);
      const existing = threads.get(native.id);
      if (existing !== undefined) {
        // A second resume can carry the persisted goal from before OpenCode answered.
        existing.providerThread =
          existing.goalRead === "reported"
            ? { ...providerThread, goal: existing.providerThread.goal ?? null }
            : providerThread;
        existing.model = native.model;
        existing.directory = directory;
        existing.agent = native.agent ?? existing.agent;
        existing.title = native.title;
        existing.rules = native.permissions;
        return existing;
      }
      const state = newThreadState(native.id, providerThread, directory, undefined);
      state.model = native.model;
      state.agent = native.agent ?? state.agent;
      state.title = native.title;
      state.rules = native.permissions;
      threads.set(native.id, state);
      return state;
    };

    /** Ends a turn whose end was lost, once OpenCode reports its session idle. */
    const finishLostTurn = Effect.fnUntraced(function* (state: ThreadState) {
      // Ignore a late end for the stopped run, then take the next start as a fresh run.
      state.unsettled = true;
      state.unsettledStarted = true;
      busy.delete(state.sessionId);
      yield* finishTurn(state, { status: "interrupted" });
    });

    /**
     * Refuses to cut or copy a session's history while something writes to
     * it: a turn of T3's, an execution seen running on the stream (a held
     * follow-up), or a run on the server this runtime does not own: one a
     * timed-out Stop or an unanswered request left behind, or any run on a
     * session loaded after the server outlived T3. A stopped turn can also
     * lose its end on the stream. A rollback waits for background subagents, whose
     * reports wake the session into the history it would cut.
     */
    const ensureQuiet = Effect.fnUntraced(function* (
      sessionId: string,
      verb: "roll back" | "fork",
    ) {
      const state = threads.get(sessionId);
      const stopped = state?.active?.interrupted ? state.active : undefined;
      const starts = state?.executionStarts;
      const stillWorking = () =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: OPENCODE_PROVIDER,
          detail: `Cannot ${verb} OpenCode session ${sessionId} while it is still working`,
        });
      if (state !== undefined) {
        if (verb === "roll back" && hasBackground(state)) return yield* stillWorking();
        if (!stopped && (state.active || busy.has(sessionId))) return yield* stillWorking();
        if (!state.unsettled && !stopped) return;
      }
      const active = yield* client.session.active().pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT));
      if (sessionId in active) return yield* stillWorking();
      if (!state || !stopped) return;
      yield* lock.withPermit(
        Effect.gen(function* () {
          // A new execution can start while the server's idle answer is in flight.
          if (
            threads.get(sessionId) !== state ||
            state.executionStarts !== starts ||
            (state.active && state.active !== stopped) ||
            (verb === "roll back" && hasBackground(state))
          )
            return yield* stillWorking();
          if (!state.active) return;
          yield* finishLostTurn(state);
        }),
      );
    });

    /**
     * Takes back steers a finished turn left in OpenCode's inbox. One whose
     * cancel fails may still be there, so it is tried again before the next prompt.
     */
    const cancelStrandedSteers = Effect.fnUntraced(function* (state: ThreadState) {
      const sessionID = Session.ID.make(state.sessionId);
      // A snapshot: a cancelled steer leaves the set.
      for (const inboxID of Array.from(state.strandedSteers)) {
        const cancelled = yield* client.session.inbox
          .cancel({ sessionID, inboxID: SessionMessage.ID.make(inboxID) })
          .pipe(
            Effect.timeout(REQUEST_REPLY_TIMEOUT),
            Effect.tapCause((cause) =>
              Effect.logWarning("Could not take back an OpenCode steer.", cause),
            ),
            Effect.exit,
            Effect.map(Exit.isSuccess),
          );
        if (cancelled) state.strandedSteers.delete(inboxID);
      }
    });

    /**
     * Clears a staged revert and waits out the empty execution `clear` runs,
     * which is no turn of T3's. 2.0.18 wakes the session after every clear,
     * with or without a stage (seen live), so that execution always comes.
     */
    const clearRevert = Effect.fnUntraced(function* (sessionId: string) {
      const settled = yield* Deferred.make<void>();
      clearing.set(sessionId, settled);
      yield* client.session.revert
        .clear({ sessionID: Session.ID.make(sessionId) })
        .pipe(
          Effect.andThen(Deferred.await(settled)),
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.ensuring(Effect.sync(() => clearing.delete(sessionId))),
        );
      stagedReverts.delete(sessionId);
    });

    /**
     * Truncates the session's history before `boundary`: OpenCode stages the
     * revert, then commits it. If either fails or is interrupted the stage is
     * cleared, since OpenCode commits a staged revert on the next prompt; a
     * clear that fails too is tried again before that prompt. Files stay where
     * they are: T3 restores its own checkpoint when the user asked for files,
     * and a rewind without files must not touch them.
     */
    const rollBackTo = Effect.fnUntraced(function* (
      sessionId: string,
      boundary: SessionMessage.ID,
    ) {
      const sessionID = Session.ID.make(sessionId);
      // Each step is bounded: a server that never answers would otherwise
      // hold the session's gate, and the next turn with it.
      yield* client.session.revert.stage({ sessionID, messageID: boundary, files: false }).pipe(
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.andThen(
          client.session.revert.commit({ sessionID }).pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT)),
        ),
        Effect.onError(() =>
          clearRevert(sessionId).pipe(
            Effect.tapError(() => Effect.sync(() => stagedReverts.add(sessionId))),
            Effect.ignore({ log: true }),
          ),
        ),
      );
    });

    /**
     * The ids fork and rollback can cut before: the session's prompts, and the
     * reports continuations answer. The list takes one type, so it reads all.
     */
    const userMessages = (sessionId: string) =>
      OpenCode2Client.paginate(
        { sessionID: Session.ID.make(sessionId), limit: 100 },
        client.message.list,
      ).pipe(
        Stream.runCollect,
        Effect.map(
          (messages) =>
            new Set(
              messages.flatMap((message) =>
                message.type === "user" || message.type === "synthetic" ? [String(message.id)] : [],
              ),
            ),
        ),
      );

    /** The session's history as V2 messages, read after any change T3 made to it. */
    const snapshotOf = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
      sessionId: string,
    ) {
      const history = yield* OpenCode2Client.paginate(
        { sessionID: Session.ID.make(sessionId), order: "asc" as const, limit: 100 },
        client.message.list,
      ).pipe(Stream.runCollect);
      const snapshotAt = yield* DateTime.now;
      const messages = history.flatMap((message): Array<OrchestrationV2ConversationMessage> => {
        const text =
          message.type === "user"
            ? message.text
            : message.type === "assistant"
              ? textOf(message.content)
              : "";
        if (text.length === 0 || (message.type !== "user" && message.type !== "assistant")) {
          return [];
        }
        const createdAt = message.time.created;
        return [
          {
            createdBy: message.type === "user" ? "user" : "agent",
            creationSource: "provider",
            id: idAllocator.derive.messageFromProviderItem({
              driver,
              nativeItemId: message.id,
            }),
            threadId: providerThread.appThreadId ?? input.threadId,
            runId: null,
            nodeId: null,
            role: message.type,
            text,
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          },
        ];
      });
      const lastUser = history.findLast((message) => message.type === "user")?.id;
      return {
        providerThread: {
          ...providerThread,
          providerSessionId: input.providerSessionId,
          nativeConversationHeadRef: lastUser === undefined ? null : ref(lastUser, "weak"),
          status: "idle" as const,
          updatedAt: snapshotAt,
        },
        messages,
        runtimeRequests: [],
      };
    });

    const promptSkills = Effect.fnUntraced(function* (text: string, directory: string) {
      const mentions = new Set(
        [...userTextOfExpandedCitations(text).matchAll(SKILL_MENTION_PATTERN)].flatMap(
          (match) => match[2] ?? [],
        ),
      );
      if (mentions.size === 0) return [];
      const list = () =>
        client.skill
          .list({ location: { directory } })
          .pipe(Effect.map((list) => new Set<string>(list.data.map((skill) => skill.id))));
      const first = yield* list().pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.option);
      if (Option.isNone(first)) return [];
      const known = first.value;
      // OpenCode can list skills before its directory scan finishes. The model
      // list waits for that scan. Bound the whole second check, including on a steer.
      if ([...mentions].some((name) => !known.has(name))) {
        const retry = yield* readModels(directory).pipe(
          Effect.andThen(list),
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.option,
        );
        if (Option.isSome(retry)) for (const name of retry.value) known.add(name);
      }
      return [...mentions].flatMap((id) => (known.has(id) ? [{ id: Skill.ID.make(id) }] : []));
    });

    const promptImages = Effect.fnUntraced(function* (attachments: ReadonlyArray<ChatAttachment>) {
      const images: Array<PromptImages.PromptImage> = [];
      // An external server may not share T3's attachment directory.
      if (connection.external) return images;
      for (const attachment of attachments) {
        if (!isProviderNativeImageAttachment(attachment)) continue;
        const path = host.resolveAttachmentPath(attachment);
        if (path === null) continue;
        // OpenCode rejects the whole prompt if an attached file is missing.
        const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
        if (exists) images.push({ path, name: attachment.name });
      }
      return images;
    });

    const promptText = (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
      providerMessageTextWithAttachmentPaths({
        text: turnInput.message.text,
        attachments: turnInput.message.attachments,
        resolveAttachmentPath: host.resolveAttachmentPath,
      }).trim();

    type McpTarget = { readonly name: string; readonly directory: string };
    // OpenCode can finish an add after the caller leaves. A delete sent
    // before then can get a 404 and leave the new registration behind.
    const mcpWrites = yield* KeyedLock.make<string>();
    const writeMcp =
      (target: McpTarget) =>
      <A, E>(write: Effect.Effect<A, E>) =>
        mcpWrites
          .withLock(`${target.directory}\0${target.name}`, write.pipe(Effect.timeout("1 minute")))
          .pipe(
            Effect.forkIn(sessionScope, { startImmediately: true }),
            Effect.flatMap(Fiber.join),
          );

    // During shutdown the session's writes have ended and its scope is closing.
    const removeMcp = (mcp: McpTarget, shutdown = false) => {
      const remove = Effect.suspend(() =>
        client.mcp.remove({ server: mcp.name, location: { directory: mcp.directory } }),
      );
      return (shutdown ? remove : writeMcp(mcp)(remove)).pipe(
        Effect.catchTags({ McpServerNotFoundError: () => Effect.void }),
        Effect.timeout("5 seconds"),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not remove an MCP server from OpenCode.", {
            server: mcp.name,
            errorTag: causeErrorTag(cause),
            reasonCount: cause.reasons.length,
          }).pipe(Effect.as(false)),
        ),
      );
    };

    // User servers an unloaded thread failed to remove, retried at shutdown.
    const strandedUserMcp: Array<{ readonly name: string; readonly directory: string }> = [];

    // T3's MCP registrations outlive a session only on an external server; a
    // spawned one forgets them when it stops.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [
          ...[...threads.values()].flatMap((state) => [
            ...(state.mcp === undefined ? [] : [state.mcp]),
            ...state.userMcp,
          ]),
          ...strandedUserMcp,
        ],
        (mcp) => removeMcp(mcp, true),
        { concurrency: 8, discard: true },
      ),
    );

    /**
     * T3's MCP server for this thread, and the per-turn instructions. The MCP
     * server is registered for the session's directory under the thread's own
     * name and credential (the session rules allow only it), and removed when
     * the thread unloads or the session closes. OpenCode 2 has no per-prompt
     * system field, so the instructions are a session instructions entry,
     * which applies from the next step; it is only rewritten when it changes.
     */
    /**
     * Registers the thread's MCP servers every turn, since idle Location
     * eviction drops them, and removes the ones settings no longer give it.
     * Each server is optional: one OpenCode rejects is logged and the turn still runs.
     */
    const prepareUserMcp = Effect.fnUntraced(function* (
      state: ThreadState,
      threadId: ThreadId,
      directory: string,
      mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
    ) {
      // External directories and registrations are shared with other clients.
      if (connection.external) return;
      const servers = mcpSession?.tools?.servers ?? [];
      if (servers.length === 0 && state.userMcp.length === 0) return;
      const prefix = yield* userMcpPrefixFor(threadId);
      const wanted = new Set(servers.map((server) => `${prefix}-${server.name}`));
      // One whose removal fails stays tracked, so the next turn or Stop retries it.
      state.userMcp = yield* Effect.filter(
        state.userMcp,
        (mcp) =>
          mcp.directory === directory && wanted.has(mcp.name)
            ? Effect.succeed(true)
            : removeMcp(mcp).pipe(Effect.map((removed) => !removed)),
        { concurrency: 8 },
      );
      for (const server of servers) {
        const name = `${prefix}-${server.name}`;
        // Tracked before the add, so Stop also removes one an interruption cut short.
        if (!state.userMcp.some((mcp) => mcp.name === name && mcp.directory === directory)) {
          state.userMcp.push({ name, directory, server: server.name });
        }
        // Re-adding an unchanged config keeps its existing connection.
        yield* client.mcp
          .add({
            server: name,
            location: { directory },
            config:
              server.transport.type === "stdio"
                ? new Mcp.LocalConfig({
                    type: "local",
                    command: [server.transport.command, ...server.transport.args],
                    environment: mcpServerVariableRecord(server.transport.env),
                  })
                : new Mcp.RemoteConfig({
                    type: "remote",
                    url: server.transport.url,
                    headers: mcpServerVariableRecord(server.transport.headers),
                    ...(server.transport.oauth && {
                      oauth: new Mcp.OAuthConfig({
                        client_id: server.transport.oauth.clientId,
                        ...(server.transport.oauth.clientSecret && {
                          client_secret: server.transport.oauth.clientSecret.value,
                        }),
                      }),
                    }),
                  }),
          })
          .pipe(
            writeMcp({ name, directory }),
            Effect.timeout(INVENTORY_TIMEOUT),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not add an MCP server to OpenCode.", {
                server: server.name,
                errorTag: causeErrorTag(cause),
                reasonCount: cause.reasons.length,
              }),
            ),
          );
      }
    });

    /** Adding a server again keeps its connection, but also a failure. True when it connected anew. */
    const reconnectMcp = Effect.fnUntraced(
      function* (mcp: NonNullable<ThreadState["mcp"]>) {
        if (mcp.statusChanged !== true) return false;
        mcp.statusChanged = false;
        const location = { directory: mcp.directory };
        // A failed check gets no second status event. Retry it on the next prompt.
        const { data } = yield* client.mcp.list({ location }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              mcp.statusChanged = true;
            }),
          ),
        );
        const status = data.find((entry) => entry.name === mcp.name)?.status.status;
        if (status !== "connected") mcp.statusChanged = true;
        if (status !== "failed") return false;
        yield* client.mcp.connect({ server: mcp.name, location });
        return true;
      },
      Effect.timeout(T3_MCP_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not reconnect SSHCode's MCP server to OpenCode.", cause).pipe(
          Effect.as(false),
        ),
      ),
    );

    const prepareTurn = Effect.fnUntraced(function* (
      sessionId: string,
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) {
      const mcpSession = yield* mcpSessions.read(turnInput.threadId);
      const directory = turnInput.runtimePolicy.cwd ?? host.paths.cwd;
      const name = yield* mcpServerNameFor(turnInput.threadId);
      // An external server may not reach T3's MCP endpoint, as with 1.x.
      const wanted =
        mcpSession === undefined || connection.external
          ? undefined
          : { name, directory, credential: mcpSession.authorizationHeader };
      if (
        state.mcp !== undefined &&
        (wanted === undefined ||
          state.mcp.directory !== wanted.directory ||
          state.mcp.credential !== wanted.credential)
      ) {
        yield* removeMcp(state.mcp);
        state.mcp = undefined;
      }
      // T3's tools are an addition: a server that cannot add them still runs the turn.
      // An idle project eviction forgets runtime servers. Re-adding the same
      // configuration preserves a live connection and restores an evicted one.
      let mcpAvailable = false;
      if (wanted !== undefined) {
        const fresh = !state.mcp?.added;
        const registered: NonNullable<ThreadState["mcp"]> = (state.mcp ??= wanted);
        mcpAvailable = yield* client.mcp
          .add({
            server: name,
            location: { directory },
            config: new Mcp.RemoteConfig({
              type: "remote",
              url: mcpSession!.endpoint,
              headers: { Authorization: wanted.credential },
              oauth: false,
            }),
          })
          .pipe(
            writeMcp(registered),
            Effect.timeout(T3_MCP_TIMEOUT),
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not add SSHCode's MCP server to OpenCode.", cause).pipe(
                Effect.as(false),
              ),
            ),
          );
        if (mcpAvailable) registered.added = true;
        const reconnected = mcpAvailable && (yield* reconnectMcp(registered));
        // Before 2.2.6 OpenCode loads a new server's tools after a 100 ms debounce.
        if (
          mcpAvailable &&
          (fresh || reconnected) &&
          compareSemverVersions(connection.version, "2.2.6") < 0
        ) {
          yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
        }
      }
      const toolCatalog =
        !mcpAvailable || mcpSession?.toolDiscoveryCatalog === undefined
          ? ""
          : yield* mcpSession.toolDiscoveryCatalog;
      yield* prepareUserMcp(
        state,
        turnInput.threadId,
        directory,
        connection.external
          ? undefined
          : yield* McpProviderSession.withCommandsOnFirstUse(mcpSession, {
              cwd: directory,
              environment: connection.environment,
            }),
      );
      const subagents = yield* SubagentsEnabled;
      const machineInstructions = host.machineInstructions?.(instanceId, driver);
      const forSession = (isSubagent: boolean, model?: string) =>
        [
          buildRuntimeInstructions({
            harness: "OpenCode",
            model,
            machineInstructions,
          }),
          t3OrchestrationSystemPrompt(mcpAvailable, turnInput.threadId, subagents, isSubagent),
          toolCatalog && openCodeMcpDiscoveryInstructions(name, toolCatalog),
        ]
          .filter((part) => part !== undefined && part.length > 0)
          .join("\n\n");
      const childValue = forSession(true);
      if (state.childInstructions?.value !== childValue) {
        state.childInstructions = { value: childValue, sent: new Set() };
      }
      const instructions = forSession(
        turnInput.appThread.lineage?.relationshipToParent === "subagent",
        turnInput.modelSelection.model,
      );
      if (instructions !== state.instructions) {
        yield* client.session.instructions.entry.put({
          sessionID: Session.ID.make(sessionId),
          key: INSTRUCTIONS_KEY,
          value: instructions,
        });
        state.instructions = instructions;
      }
    });

    const markBefore = (sessionId: string, before: string | null) =>
      Effect.sync(() => {
        const turn = threads.get(sessionId)?.active;
        if (turn !== undefined) turn.before = before;
      });

    /** Installs a turn T3 started; every path after it ends the turn with a terminal. */
    const beginTurn = (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      awaitingStart: boolean,
    ) =>
      Effect.gen(function* () {
        const startedAt = yield* DateTime.now;
        const nativeTurnId = `${state.sessionId}:attempt:${turnInput.attemptId}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          // The user message it prompts with, where fork and rollback cut. A
          // continuation prompts nothing; it records the report it answers
          // once it takes its execution.
          nativeTurnRef: ref(
            isContinuation(turnInput)
              ? wakeTurnId(state.sessionId, turnInput.attemptId)
              : turnPromptId(state.sessionId, turnInput),
            "weak",
          ),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };
        const turn = makeTurn(turnInput, providerTurn, { scope: "", awaitingStart });
        // No stream is left to end this turn, so it must not start.
        if (streamFailure !== undefined) {
          return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
            driver,
            providerSessionId: input.providerSessionId,
            cause: streamFailure,
          });
        }
        state.active = turn;
        yield* emitProviderTurn(turn, providerTurn);
        state.providerThread = {
          ...state.providerThread,
          status: "active",
          firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
          lastRunOrdinal: turnInput.runOrdinal,
          updatedAt: startedAt,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: state.providerThread,
        });
        yield* setSessionStatus("running", null);
        return turn;
      });

    /** Feeds a held execution's events to the turn now running on its session. */
    const replay = Effect.fnUntraced(function* (wake: Wake) {
      wake.dropped = true;
      for (const event of wake.events) yield* route(event, sessionOfEvent(event), true);
    });

    /**
     * Drops held executions no turn will take. The subagents one started are
     * named only by its replay, so they stop routing to the thread at once and
     * become strays for {@link stopStrays}. A subagent that registered its own
     * call outside the held execution is the thread's, and is left alone.
     */
    const discardWakes = (caller: ThreadState, wakes: ReadonlyArray<Wake>) => {
      const retired = new Set<string>();
      const retire = (childId: string) => {
        const info = announced.get(childId);
        if (info === undefined) return;
        announced.delete(childId);
        childOwners.delete(childId);
        strays.set(childId, caller);
        retired.add(childId);
        // OpenCode reports its end to the session that called it; that
        // report answers no turn, so the execution it wakes is stopped. A
        // deeper one reports to a stray, which T3 does not track.
        threads.get(info.parentID ?? "")?.stoppedChildren.add(childId);
      };
      for (const wake of wakes) {
        wake.dropped = true;
        for (const childId of wake.children) retire(childId);
      }
      // Their own subagents, at any depth, were announced live but no call
      // of the thread's names them either.
      for (let grew = retired.size > 0; grew;) {
        grew = false;
        for (const [childId, info] of announced) {
          if (info.parentID === undefined || !retired.has(info.parentID)) continue;
          retire(childId);
          grew = true;
        }
      }
    };

    /**
     * Stops a thread's strays one by one, as a Stop stops background
     * subagents, and never under `lock`: one that does not answer would
     * otherwise hold up every event. A stray is forgotten once stopped or
     * gone; one still running waits for the next Stop.
     */
    const stopStrays = (thread: ThreadState) =>
      Effect.forEach(
        [...strays].flatMap(([childId, caller]) => (rootOf(caller) === thread ? [childId] : [])),
        (childId) =>
          client.session.interrupt({ sessionID: Session.ID.make(childId) }).pipe(
            Effect.asVoid,
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.tap(() => Effect.sync(() => strays.delete(childId))),
            Effect.ignore({ log: true }),
          ),
        { discard: true },
      );

    /**
     * A user turn that starts while OpenCode runs an execution on its own: the
     * prompt joins that execution, so the turn takes it, and its continuation
     * turn is no longer needed. Executions that already ended stay for theirs.
     */
    const takeRunningWake = Effect.fnUntraced(function* (state: ThreadState) {
      const wake = state.wakes.at(-1);
      if (wake?.running !== true) return;
      state.wakes.pop();
      yield* replay(wake);
    });

    /**
     * The continuation turn for an execution OpenCode started on its own: it
     * takes the wake it was dispatched for, named by its message, and ends
     * with it. Wakes held before that one had their continuation cancelled or
     * dropped before it started, so nothing will replay them: they are
     * dropped. One already taken (a user turn joined it) leaves nothing to
     * run, so the turn ends at once.
     */
    const runWake = Effect.fnUntraced(function* (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) {
      yield* beginTurn(state, turnInput, false);
      yield* lock.withPermit(
        Effect.gen(function* () {
          const index = state.wakes.findIndex(
            (held) => held.messageId === turnInput.message.messageId,
          );
          if (index < 0) return yield* finishTurn(state, { status: "completed" });
          // Queued continuations can't be reordered (they carry a notification),
          // so an earlier wake here lost its continuation to a cancel or a failed
          // dispatch. Dropping it keeps that wake from pinning the session.
          discardWakes(state, state.wakes.splice(0, index));
          yield* Effect.forkIn(stopStrays(state), sessionScope);
          const wake = state.wakes.shift()!;
          const turn = state.active;
          if (turn !== undefined && wake.after !== undefined) turn.before = wake.after;
          // Its first report is where its history begins, so fork and rollback cut there.
          if (turn !== undefined && wake.first !== undefined) {
            turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: ref(wake.first, "weak") };
          }
          // The execution still runs, so the run a mark waits on is this one or
          // was over before it started: its end, still to come, is this turn's.
          if (wake.running) state.unsettled = false;
          yield* replay(wake);
        }),
      );
    });

    /**
     * Stops a thread's background subagents and any execution OpenCode is
     * running on its own. Their sessions end as interrupted; the reports
     * OpenCode then queues wake the parent into an execution that is stopped
     * as well, so no turn takes it. A subagent the Stop did not reach runs on,
     * so its call stays tracked: the session is not released under it, and
     * the next Stop tries it again.
     */
    const stopBackground = Effect.fnUntraced(function* (state: ThreadState) {
      const calls = runningCalls(state).filter(
        (call) => call.background && (!state.active || childrenOf(call).length > 0),
      );
      // Every session under the thread, which a stopped subagent may report to.
      const callers = sessionsOf(state);
      // A subagent whose call ended runs again when OpenCode wakes it to
      // answer a report of its own background subagent.
      const followUps = callers.filter(
        (caller) =>
          caller.subagent !== undefined &&
          busy.has(caller.sessionId) &&
          !isOrchestrationV2WorkActive(caller.subagent.call.status),
      );
      const stopped = yield* interruptChildren(calls, false);
      // Its end closes its turn; one the Stop did not reach stays pending work.
      for (const followUp of followUps) {
        yield* client.session
          .interrupt({ sessionID: Session.ID.make(followUp.sessionId) })
          .pipe(
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.ignore({ log: true }),
          );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const call of stopped) yield* settleCall(call, "interrupted");
          // A report already queued starts a follow-up the Stop must end too.
          for (const caller of callers) {
            for (const report of caller.reports.values()) {
              caller.stoppedChildren.add(report.sourceId);
            }
          }
          // A held wake no turn will take: its execution is stopped, not replayed.
          const running = state.wakes.some((wake) => wake.running);
          discardWakes(state, state.wakes.splice(0));
          if (running) {
            markUnsettled(state);
            yield* client.session
              .interrupt({ sessionID: Session.ID.make(state.sessionId) })
              .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
          }
        }),
      );
      // Subagents of held executions this or an earlier Stop dropped.
      yield* stopStrays(state);
    });

    /**
     * What a turn sends: `/compact` compacts, `/name args` naming a workspace
     * command runs it, and anything else is a prompt with the `$skill`s it
     * names attached. Commands and skills are read from the session's
     * directory only when the text could use them. A turn stopped meanwhile
     * sends nothing.
     */
    const submit = Effect.fnUntraced(function* (
      sessionId: string,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      state: ThreadState,
      turn: ActiveTurn,
    ) {
      const sessionID = Session.ID.make(sessionId);
      /** Whether the turn still sends; past this point a Stop goes to the server. */
      const sending = () => {
        if (state.active !== turn || turn.interrupted) return false;
        turn.unsent = false;
        return true;
      };
      const text = turnInput.message.text.trim();
      const bare = turnInput.message.attachments.length === 0;
      // The turn's own id, so fork and rollback cut before this turn's item.
      const id = turnPromptId(sessionId, turnInput);
      if (bare && text === "/compact") {
        if (!sending()) return;
        return yield* client.session.compact({ sessionID, id }).pipe(Effect.asVoid);
      }
      const location = { directory: turnInput.runtimePolicy.cwd ?? host.paths.cwd };
      const command = bare ? commandOf(text) : undefined;
      if (command !== undefined) {
        const commands = yield* client.command.list({ location }).pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.map((list) => list.data),
          Effect.orElseSucceed(() => []),
        );
        if (commands.some((entry) => entry.name === command.name)) {
          // `session.command` takes no id of T3's and its answer carries none,
          // so the turn remembers where the history stood before it.
          const newest = yield* client.message.list({ sessionID, order: "desc", limit: 1 });
          const before = newest.data[0]?.id ?? null;
          yield* markBefore(sessionId, before);
          if (!sending()) return;
          // The reply waits for the whole execution, which may wait on a question this turn must answer.
          const commandStart = yield* Deferred.make<void>();
          commandStarts.set(sessionId, commandStart);
          const reply = yield* client.session.command({ sessionID, ...command }).pipe(
            Effect.tapError(() =>
              Deferred.isDoneUnsafe(commandStart)
                ? Effect.logWarning("OpenCode command failed after it started.")
                : Effect.void,
            ),
            Effect.exit,
            Effect.ensuring(
              Effect.sync(() => {
                if (commandStarts.get(sessionId) === commandStart) commandStarts.delete(sessionId);
              }),
            ),
            Effect.forkIn(sessionScope),
          );
          const replied = yield* Effect.raceFirst(
            Fiber.join(reply).pipe(Effect.asSome),
            Deferred.await(commandStart).pipe(Effect.as(Option.none())),
          );
          // Once started, the execution's events own the turn.
          if (Option.isNone(replied)) return;
          const answer = Exit.match(replied.value, {
            onFailure: (cause) => goalAnswer(Cause.squash(cause)),
            onSuccess: () => undefined,
          });
          if (answer !== undefined) {
            return yield* lock.withPermit(
              Effect.suspend(() =>
                state.active === turn
                  ? showNotice(state, turn, `goal:${turn.providerTurn.id}`, answer).pipe(
                      Effect.andThen(finishTurn(state, { status: "completed" })),
                    )
                  : Effect.void,
              ),
            );
          }
          yield* replied.value;
          // A command that never prompts the model starts no execution, so no event ends its turn.
          const idle = () => state.active === turn && !busy.has(sessionId);
          if (!idle()) return;
          const active = yield* client.session
            .active()
            .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
          // Its outcome is unknown, so fail it visibly; a trailing execution end is swallowed and the next turn rechecks.
          const settleUnchecked = (message: string) =>
            Effect.logWarning(message).pipe(
              Effect.andThen(
                lock.withPermit(
                  Effect.suspend(() => {
                    // A held end means an execution ran during the check and owns the turn.
                    if (!idle() || turn.heldEnd !== undefined) return Effect.void;
                    markUnsettled(state);
                    return finishTurn(
                      state,
                      turn.interrupted
                        ? { status: "interrupted" }
                        : {
                            status: "failed",
                            failure: makeProviderFailure({
                              message:
                                "SSHCode couldn't confirm how the OpenCode command ended. Check what it did before you run it again.",
                              class: "provider_error",
                            }),
                          },
                    );
                  }),
                ),
              ),
            );
          if (active._tag === "None") {
            return yield* settleUnchecked("Could not check whether an OpenCode command started.");
          }
          if (sessionId in active.value) return;
          // An execution that already ended left history behind; its events may still trail this reply.
          const ran = yield* OpenCode2Client.paginate(
            { sessionID, order: "desc" as const, limit: 1 },
            client.message.list,
          ).pipe(
            Stream.takeWhile((message) => message.id !== before),
            Stream.filter(
              (message) =>
                message.type === "user" || message.type === "assistant" || message.type === "idle",
            ),
            Stream.runHead,
            Effect.timeout(ACTIVE_CHECK_TIMEOUT),
            Effect.option,
          );
          if (ran._tag === "None") {
            return yield* settleUnchecked("Could not check whether an OpenCode command ran.");
          }
          if (ran.value._tag === "Some") return;
          return yield* lock.withPermit(
            Effect.suspend(() =>
              idle()
                ? endExecution(state, turn, {
                    status: turn.interrupted ? "interrupted" : "completed",
                  })
                : Effect.void,
            ),
          );
        }
      }
      const skills = yield* promptSkills(text, location.directory);
      const images = yield* promptImages(turnInput.message.attachments);
      if (!sending()) return;
      // Sent into an execution already running, the prompt waits for its next step like a steer:
      // if that execution ends first, OpenCode starts another one for it.
      if (busy.has(sessionId) && !turn.awaitingStart) {
        const { threadId, runId, message } = turnInput;
        turn.steers.set(id, {
          server: client,
          sent: { threadId, runId, messageId: message.messageId },
          waiting: false,
        });
      }
      const { stopRequests } = turn;
      return yield* PromptImages.promptWithoutDamagedImages(
        images,
        () => sending() && turn.stopRequests === stopRequests,
        (images, leftOut) =>
          client.session.prompt({
            sessionID,
            id,
            ...PromptImages.promptImageFiles(images),
            text: PromptImages.withLeftOutImages(promptText(turnInput), leftOut),
            ...(skills.length === 0 ? {} : { skills }),
          }),
      );
    });

    const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      get providerSession() {
        return session;
      },
      events: Stream.fromQueue(events),
      // A background subagent keeps its session busy after its parent's turn,
      // and a held wake still needs its turn: idle release must wait for both.
      hasPendingBackgroundWork: Effect.sync(() =>
        [...threads.values()].some((state) => owesWork(state) || state.leftovers.size > 0),
      ),
      hasPendingBackgroundWorkForThread: (providerThread) =>
        Effect.sync(() => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeId == null ? undefined : threads.get(nativeId);
          return state !== undefined && (hasBackground(state) || state.leftovers.size > 0);
        }),
      // All chats of an account share this server, which keeps its version while it runs.
      programReplaced: Effect.suspend(() => connection.programMoved ?? Effect.succeed(false)),
      // A caller that names no directory gets the one this session opened in.
      getModelContextWindow: (selection, cwd) =>
        selection.instanceId === instanceId
          ? windowOf(cwd === undefined ? session.cwd : cwd, selection.model)
          : undefined,
      ensureThread: (threadInput) =>
        Effect.gen(function* () {
          if (threadInput.existingProviderThread?.nativeThreadRef != null) {
            return yield* runtime.resumeThread({
              providerThread: threadInput.existingProviderThread,
              threadId: threadInput.threadId,
              modelSelection: threadInput.modelSelection,
              runtimePolicy: threadInput.runtimePolicy,
            });
          }
          yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          const requested = modelRef(threadInput.modelSelection);
          const model = requested && withListedVariant(requested, threadInput.runtimePolicy.cwd);
          if (model === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: malformedModel(threadInput.modelSelection.model),
            });
          }
          const directory = threadInput.runtimePolicy.cwd ?? host.paths.cwd;
          const policy = threadInput.runtimePolicy;
          // A new session runs OpenCode's default agent.
          const permissions = yield* rulesFor(
            { directory, agent: "build", grants: [] },
            policy,
            threadInput.threadId,
          );
          const title = threadInput.title?.trim() || undefined;
          // A session created with a title is never titled by OpenCode's own model.
          const created = yield* client.session.create({
            location: Location.PublicRef.make({ directory: AbsolutePath.make(directory) }),
            model,
            permissions,
            ...(title === undefined ? {} : { title }),
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...(threadInput.existingProviderThread ?? {
              id: idAllocator.derive.providerThread({ driver, nativeThreadId: created.id }),
              driver,
              providerInstanceId: instanceId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
            }),
            providerSessionId: input.providerSessionId,
            nativeThreadRef: ref(created.id),
            nativeConversationHeadRef: null,
            status: "idle",
            updatedAt: createdAt,
          };
          const state = register(
            providerThread,
            {
              id: created.id,
              model: created.model,
              agent: created.agent,
              title: title ?? created.title,
              permissions,
            },
            directory,
          );
          state.policy = policy;
          return state.providerThread;
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: threadInput.threadId,
                  cause,
                }),
          ),
        ),
      resumeThread: (threadInput) =>
        Effect.gen(function* () {
          const sessionId = yield* sessionIdOf(threadInput.providerThread);
          if (threadInput.runtimePolicy !== undefined) {
            yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          }
          // 1.x session ids survive the upgrade; a server without this session
          // fails the resume, so T3 recreates the thread with a handoff.
          const native = yield* client.session.get({ sessionID: Session.ID.make(sessionId) });
          const providerThread: OrchestrationV2ProviderThread = {
            ...threadInput.providerThread,
            providerSessionId: input.providerSessionId,
            status: "idle",
            updatedAt: yield* DateTime.now,
          };
          const cwd = threadInput.runtimePolicy?.cwd;
          const loaded = threads.has(sessionId);
          const state = register(providerThread, native, cwd ?? native.location.directory);
          if (!loaded && providerThread.goal?.status === "active") state.goalRead = "needed";
          // OpenCode keeps no request across its own restart, but a server that
          // outlived T3 may still wait on one T3 no longer shows.
          if (!loaded) yield* stopLeftoverRequests(state);
          // The session gets the rules for this thread's mode: it may have run
          // another mode, or been made by 1.x or an earlier build.
          yield* writeRules(state, threadInput.runtimePolicy ?? state.policy);
          // A thread moved to another worktree takes its session with it.
          if (cwd != null && native.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(sessionId),
              directory: AbsolutePath.make(cwd),
            });
          }
          if (state.goalRead === "needed") yield* Effect.forkIn(readGoal(state), sessionScope);
          return state.providerThread;
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
          ),
        ),
      // `/compact` is its own turn, which `startTurn` sends as `session.compact`.
      compactThread: (turnInput) =>
        runtime.startTurn({ ...turnInput, message: { ...turnInput.message, text: "/compact" } }),
      startTurn: (turnInput) =>
        Effect.gen(function* () {
          // Its checks and setup take the session's gate, so a rollback or
          // fork sees either no turn or this one installed; the prompt after
          // it does not hold the gate.
          const prepare = exclusive(turnInput.providerThread)(
            Effect.gen(function* () {
              const sessionId = yield* sessionIdOf(turnInput.providerThread);
              const state = threads.get(sessionId);
              if (state === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} is not registered`,
                });
              }
              if (state.active !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} already has an active turn`,
                });
              }
              // OpenCode already ran this turn on its own; it prompts nothing.
              if (isContinuation(turnInput)) return yield* runWake(state, turnInput);
              // After a timed-out Stop the server says whether that run is gone. A
              // run still going is stopped again and this turn fails so it can be
              // sent again; a run that is gone may still have its end on the
              // stream, which the turn skips.
              const afterUnsettled = state.unsettled;
              let stillStopping = false;
              if (state.unsettled) {
                const active = yield* client.session
                  .active()
                  .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT));
                stillStopping = sessionId in active;
                if (stillStopping) {
                  yield* client.session
                    .interrupt({ sessionID: Session.ID.make(sessionId) })
                    .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
                }
              }
              // Installs the turn; every path after it ends the turn with a terminal.
              const begin = beginTurn(state, turnInput, afterUnsettled).pipe(
                Effect.tap((turn) =>
                  Effect.sync(() => {
                    turn.unsent = true;
                    // Clear unsettled only once the turn installs, so a setup retry keeps awaitingStart.
                    if (!stillStopping) state.unsettled = false;
                  }),
                ),
              );
              if (stillStopping) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: OPENCODE_2_STILL_STOPPING,
                    class: "provider_error",
                  }),
                });
              }
              // A turn T3 will not run still starts and fails, so the refusal is what
              // the user reads.
              const requested = modelRef(turnInput.modelSelection);
              const model = requested && withListedVariant(requested, turnInput.runtimePolicy.cwd);
              if (model === undefined) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: malformedModel(turnInput.modelSelection.model),
                    class: "validation_error",
                  }),
                });
              }
              // Plan mode is OpenCode's `plan` agent, switched before the rules are
              // written so they keep that agent's own path allows. Switching to or
              // from `plan` queues OpenCode's own "Plan mode" reminder for the prompt.
              const agent = agentFor(turnInput);
              if (agent !== state.agent) {
                yield* client.session.switchAgent({
                  sessionID: Session.ID.make(sessionId),
                  agent: Agent.ID.make(agent),
                });
                state.agent = agent;
              }
              // The thread's mode may have changed since the session was loaded,
              // and its subagents still running hold the rules they started with.
              // Those run on whether or not this turn starts, so theirs are best effort.
              yield* writeRules(state, turnInput.runtimePolicy);
              // A thread renamed since the last turn, or titled after its first prompt.
              yield* writeTitle(state, turnInput.appThread.title).pipe(
                Effect.timeout(REQUEST_REPLY_TIMEOUT),
                Effect.ignore({ log: true }),
              );
              for (const call of runningCalls(state)) {
                if (call.child === undefined) continue;
                yield* writeRules(call.child, turnInput.runtimePolicy).pipe(
                  Effect.timeout(REQUEST_REPLY_TIMEOUT),
                  Effect.ignore({ log: true }),
                );
              }
              // A selection changed since the last turn applies now; OpenCode keeps
              // the session's model otherwise.
              if (!sameModel(model, state.model)) {
                yield* client.session.switchModel({ sessionID: Session.ID.make(sessionId), model });
                state.model = model;
              }
              // Steers a stopped turn never delivered would reach the model first,
              // and a revert a failed rollback left staged would be committed.
              yield* cancelStrandedSteers(state);
              if (stagedReverts.has(sessionId)) yield* clearRevert(sessionId);
              yield* prepareTurn(sessionId, state, turnInput);
              const turn = yield* begin;
              yield* showStartProblems(state);
              if (requested?.variant && requested.variant !== model.variant) {
                const notice = thinkingFallbackNotice(requested.variant, model.variant, "OpenCode");
                const reported = reportedVariantNotices.get(state) ?? new Set<string>();
                if (!reported.has(notice)) {
                  const id = `${turn.providerTurn.id}:thinking-fallback`;
                  yield* showNotice(state, turn, id, notice);
                  reported.add(notice);
                  reportedVariantNotices.set(state, reported);
                }
              }
              // An execution OpenCode is running on its own takes this prompt at
              // its next step, so this turn is that execution from here on.
              yield* lock.withPermit(takeRunningWake(state));
              return { state, sessionId, turn };
            }),
          );
          yield* waitForStream;
          // The stream can drop during setup too. Only beginTurn refuses with this error,
          // before installing a turn or sending a prompt. Recheck the session after reconnecting.
          const started = yield* prepare.pipe(
            Effect.catchTags({
              ProviderAdapterEventStreamError: () => waitForStream.pipe(Effect.andThen(prepare)),
            }),
          );
          if (started === undefined) return;
          const { state, sessionId, turn } = started;
          yield* submit(sessionId, turnInput, state, turn).pipe(
            // Deleted outside T3: the thread is broken, and forgetting it makes
            // the next turn resume, fail, and recreate it with a handoff.
            Effect.catchTags({
              SessionNotFoundError: () =>
                finishTurn(
                  state,
                  {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "The OpenCode session no longer exists. Send the message again to continue in a new session.",
                      class: "provider_error",
                    }),
                  },
                  "broken",
                ).pipe(Effect.andThen(Effect.sync(() => threads.delete(sessionId)))),
            }),
            Effect.tapError((cause) =>
              state.active === turn
                ? Effect.gen(function* () {
                    // Without a clear rejection the server may have taken the
                    // prompt, so the next turn checks before it prompts again.
                    if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) markUnsettled(state);
                    else turn.steers.delete(turnPromptId(sessionId, turnInput));
                    yield* finishTurn(state, {
                      status: "failed",
                      failure: makeProviderFailure({ cause, class: "provider_error" }),
                    });
                  })
                : Effect.void,
            ),
          );
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                }),
          ),
        ),
      steerTurn: (steerInput) =>
        Effect.gen(function* () {
          const sessionId = yield* sessionIdOf(steerInput.providerThread);
          const state = threads.get(sessionId);
          const turn = state?.active;
          if (
            state === undefined ||
            turn === undefined ||
            turn.providerTurn.id !== steerInput.providerTurnId ||
            turn.interrupted
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: OPENCODE_PROVIDER,
              providerThreadId: steerInput.providerThread.id,
            });
          }
          const inboxID = steerPromptId(sessionId, steerInput.message.messageId);
          // A retried steer that already reached the model is not sent again.
          if (turn.settledInbox.has(inboxID)) return;
          const admission: SteerInTurn = {
            sent: {
              threadId: steerInput.threadId,
              runId: steerInput.runId,
              messageId: steerInput.message.messageId,
            },
            waiting: false,
          };
          turn.steers.set(inboxID, admission);
          state.strandedSteers.delete(inboxID);
          const skills = yield* promptSkills(
            steerInput.message.text,
            directoryOf(turn.input.runtimePolicy.cwd),
          );
          const images = yield* promptImages(steerInput.message.attachments);
          if (state.active !== turn || turn.interrupted) {
            yield* lock.withPermit(
              Effect.gen(function* () {
                turn.steers.delete(inboxID);
                // Stop may have stranded this steer, but it never reached OpenCode.
                state.strandedSteers.delete(inboxID);
                if (state.active === turn) {
                  if (turn.interrupted && turn.heldEnd !== undefined) {
                    turn.heldEnd = { status: "interrupted" };
                  }
                  yield* endIfSettled(state, turn);
                }
              }),
            );
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
            });
          }
          const { stopRequests } = turn;
          yield* PromptImages.promptWithoutDamagedImages(
            images,
            () => state.active === turn && turn.stopRequests === stopRequests,
            (images, leftOut) => {
              admission.server = client;
              return client.session.prompt({
                sessionID: Session.ID.make(sessionId),
                id: inboxID,
                text: PromptImages.withLeftOutImages(
                  providerMessageTextWithAttachmentPaths({
                    text: steerInput.message.text,
                    attachments: steerInput.message.attachments,
                    resolveAttachmentPath: host.resolveAttachmentPath,
                  }).trim(),
                  leftOut,
                ),
                ...PromptImages.promptImageFiles(images),
                ...(skills.length === 0 ? {} : { skills }),
                delivery: "steer",
              });
            },
          ).pipe(
            Effect.tap(() =>
              lock.withPermit(
                Effect.suspend(() => {
                  // Its delivery can be reported before this answer.
                  const steer = turn.steers.get(inboxID);
                  if (steer === undefined || state.active !== turn) return Effect.void;
                  steer.waiting = true;
                  return emitSteer(steer, { status: "pending" });
                }),
              ),
            ),
            Effect.tapError((cause) =>
              lock.withPermit(
                Effect.gen(function* () {
                  turn.steers.delete(inboxID);
                  // Without a clear refusal OpenCode may hold it; the next prompt takes it back.
                  if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) state.strandedSteers.add(inboxID);
                  if (state.active === turn) yield* endIfSettled(state, turn);
                }),
              ),
            ),
          );
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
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
          const sessionId = yield* sessionIdOf(interruptInput.providerThread);
          const state = threads.get(sessionId);
          if (state === undefined) return;
          const turn = state.active;
          if (turn !== undefined && turn.providerTurn.id !== interruptInput.providerTurnId) return;
          // OpenCode stops a foreground subagent with its parent, but not a
          // background one: a user Stop (`requestRuntimeRestart`) stops those
          // too, and the execution OpenCode starts to report them. A turn
          // interrupted to restart it with new input leaves them running.
          if (interruptInput.requestRuntimeRestart === true) {
            if (turn) turn.stopBackgroundOnEnd = true;
            yield* stopBackground(state);
          }
          if (turn === undefined || state.active !== turn) return;
          // The session answers with `session.execution.interrupted`, which ends
          // the turn. A server that does not answer in time is stuck, so the turn
          // ends here instead of waiting on it.
          turn.interrupted = true;
          turn.interruptAttempts += 1;
          turn.stopRequests += 1;
          const releaseInterruptAttempt = () => {
            turn.interruptAttempts -= 1;
            if (!turn.interruptConfirmed && turn.interruptAttempts === 0) {
              turn.interrupted = false;
              turn.stopBackgroundOnEnd = false;
            }
          };
          const reply = yield* client.session
            .interrupt({ sessionID: Session.ID.make(sessionId) })
            .pipe(
              Effect.timeoutOption(INTERRUPT_TIMEOUT),
              // A Stop that never reached the server stopped nothing.
              Effect.tapError(() => Effect.sync(releaseInterruptAttempt)),
            );
          if (reply._tag === "Some" && reply.value.interrupted) {
            turn.interruptConfirmed = true;
          }
          // OpenCode can drop a run without an end event, such as when its disk is full. Before
          // the run's start is seen, an idle session may still be about to run the prompt.
          const starts = state.executionStarts;
          const active =
            reply._tag === "Some" &&
            !reply.value.interrupted &&
            state.active === turn &&
            busy.has(sessionId)
              ? yield* client.session.active().pipe(
                  Effect.timeout(ACTIVE_CHECK_TIMEOUT),
                  Effect.tapError(() => Effect.sync(releaseInterruptAttempt)),
                )
              : undefined;
          const cancelSteers = yield* lock.withPermit(
            Effect.gen(function* () {
              // An execution end can arrive on the event stream before the HTTP reply.
              if (state.active !== turn) return false;
              if (
                active !== undefined &&
                !(sessionId in active) &&
                state.executionStarts === starts &&
                // A reconnect reads what the turn missed before it settles the turn.
                streamFailure === undefined
              ) {
                for (const session of sessionsOf(state)) {
                  if (!(session.sessionId in active)) busy.delete(session.sessionId);
                }
                yield* finishLostTurn(state);
                return true;
              }
              // A confirmed Stop may never get an event on the dropped stream.
              if (
                reply._tag === "None" ||
                (reply.value.interrupted && streamFailure !== undefined)
              ) {
                markUnsettled(state);
                yield* finishTurn(state, { status: "interrupted" });
                return false;
              }
              if (reply.value.interrupted) return false;
              // Between joined executions, take back the steers the server still holds.
              const betweenExecutions = turn.heldEnd !== undefined;
              if (betweenExecutions || turn.unsent) {
                if (betweenExecutions) markUnsettled(state);
                yield* finishTurn(state, { status: "interrupted" });
                return betweenExecutions;
              }
              releaseInterruptAttempt();
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: `OpenCode session ${sessionId} had nothing running to stop`,
              });
            }),
          );
          if (cancelSteers) yield* cancelStrandedSteers(state);
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterInterruptError({
                  driver,
                  providerThreadId: interruptInput.providerThread.id,
                  providerTurnId: interruptInput.providerTurnId,
                  cause,
                }),
          ),
        ),
      subagentOutcome: Effect.fn("OpenCode2Adapter.subagentOutcome")(function* ({
        providerThread,
        subagentId,
        nativeThreadId,
        startedAt,
      }) {
        const owner = threads.get(providerThread.nativeThreadRef?.nativeId ?? "");
        if (
          owner === undefined ||
          owner.leftovers.has(subagentId) ||
          ownerOf(nativeThreadId) !== undefined
        )
          return undefined;
        owner.leftovers.add(subagentId);
        const sessionID = Session.ID.make(nativeThreadId);
        // Asked again rather than told by an event, which a dropped stream would lose. A failed
        // read says nothing about the subagent, so after minutes of them the next load asks.
        const data = yield* Effect.gen(function* () {
          if (threads.get(owner.sessionId) !== owner) return null;
          if (nativeThreadId in (yield* client.session.active())) return undefined;
          return yield* OpenCode2Client.paginate(
            { sessionID, order: "desc" as const, limit: 100 },
            client.message.list,
          ).pipe(
            Stream.takeUntil((message) => DateTime.isLessThan(message.time.created, startedAt)),
            Stream.runCollect,
          );
        }).pipe(
          Effect.timeout(RECONCILE_TIMEOUT),
          Effect.catchTags({ SessionNotFoundError: () => Effect.succeed([]) }),
          Effect.retry(RECOVERY_BACKOFF.pipe(Schedule.upTo({ duration: "5 minutes" }))),
          Effect.repeat({
            // An approval can stay open for hours. Check soon at first, then twice a minute.
            schedule: RECOVERY_BACKOFF,
            until: (read) => read !== undefined,
          }),
          Effect.catch((cause) =>
            Effect.logWarning("Could not read how an OpenCode subagent ended.", cause).pipe(
              Effect.as(null),
            ),
          ),
          Effect.ensuring(Effect.sync(() => owner.leftovers.delete(subagentId))),
        );
        if (data == null) return undefined;
        const index = data.findLastIndex(
          (message) =>
            message.type === "idle" &&
            DateTime.isGreaterThanOrEqualTo(message.time.created, startedAt),
        );
        const idle = data[index];
        const ended = idle?.type === "idle" ? idle : undefined;
        const answer = ended && data.slice(index).find((message) => message.type === "assistant");
        return {
          // Without an idle item, OpenCode was cut off or cannot tell how the run ended.
          status:
            ended?.outcome === "succeeded"
              ? "completed"
              : ended?.outcome === "failed"
                ? "failed"
                : "cancelled",
          completedAt: ended?.time.created ?? (yield* DateTime.now),
          result: answer === undefined ? null : textOf(answer.content),
        } satisfies ProviderAdapter.ProviderAdapterV2SubagentOutcome;
      }),
      unloadThread: ({ providerThread }) =>
        Effect.gen(function* () {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeId == null ? undefined : threads.get(nativeId);
          if (
            nativeId == null ||
            state === undefined ||
            state.active !== undefined ||
            hasBackground(state)
          ) {
            return;
          }
          threads.delete(nativeId);
          for (const [child, owner] of childOwners) {
            if (owner !== state) continue;
            childOwners.delete(child);
            threads.delete(child);
          }
          if (state.mcp !== undefined) yield* removeMcp(state.mcp);
          strandedUserMcp.push(
            ...(yield* Effect.filter(
              state.userMcp,
              (mcp) => removeMcp(mcp).pipe(Effect.map((removed) => !removed)),
              { concurrency: 8 },
            )),
          );
        }).pipe(exclusive(providerThread)),
      respondToRuntimeRequest: (requestInput) =>
        Effect.gen(function* () {
          const entry = pending.get(requestInput.requestId);
          if (entry === undefined || entry.answering) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `No pending OpenCode request ${requestInput.requestId}`,
            });
          }
          const { decision, answers } = requestInput;
          const { native } = entry;
          if (native.type === "permission" && decision === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `OpenCode approval request ${requestInput.requestId} requires a decision`,
            });
          }
          entry.answering = true;
          // OpenCode's own "always" saves a grant for the whole project, so a
          // session-wide answer is a rule on this session instead. The grant
          // is best effort: this request is answered either way.
          // The session that asked waits on the answer and holds the grant: a
          // subagent's own, not its parent's.
          const asker = threads.get(entry.sessionId) ?? entry.state;
          if (
            native.type === "permission" &&
            (decision === "acceptForSession" || decision === "acceptAlways")
          ) {
            const state = asker;
            for (const resource of native.save) {
              if (
                !state.grants.some(
                  (grant) => grant.action === native.action && grant.resource === resource,
                )
              ) {
                state.grants.push({ action: native.action, resource, effect: "allow" });
              }
            }
            // A subagent runs under its thread's mode.
            yield* writeRules(state, rootOf(state).policy).pipe(
              Effect.timeout(REQUEST_REPLY_TIMEOUT),
              Effect.ignore({ log: true }),
            );
          }
          const sessionID = Session.ID.make(entry.sessionId);
          // Best effort: the decline stands without the note.
          if (native.type === "permission" && decision === "decline") {
            yield* client.session
              .synthetic({
                sessionID,
                text: declinedNote(native.action, native.resources),
                delivery: "steer",
                resume: false,
              })
              .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
          }
          const hasFormAnswer =
            answers !== undefined && decision !== "decline" && decision !== "cancel";
          const delivered = yield* native.type === "permission"
            ? deliver(
                client.permission
                  .reply({
                    sessionID,
                    requestID: Permission.ID.make(native.id),
                    decision: decision !== undefined && approves(decision) ? "once" : "reject",
                    // Without a message OpenCode ends the whole run, which is Cancel.
                    ...(decision === "decline" ? { message: DECLINED } : {}),
                  })
                  .pipe(Effect.catchTags(permissionGone)),
              )
            : deliver(
                (!hasFormAnswer
                  ? client.session.form.cancel({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      // Without a message OpenCode aborts the step, and a background subagent never reports.
                      ...(asker.subagent === undefined ? {} : { message: DISMISSED }),
                    })
                  : client.session.form.reply({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      answer: formAnswer(native.form, answers),
                    })
                ).pipe(Effect.catchTags(formGone)),
              );
          yield* forgetRequest(entry);
          if (!delivered) {
            yield* abandonRequest(asker, "answer not delivered");
            if (native.type === "form" && hasFormAnswer) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver,
                requestId: requestInput.requestId,
              });
            }
          }
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver,
                  requestId: requestInput.requestId,
                  cause,
                }),
          ),
        ),
      hasRestartPrompt: ({ providerThread, turn, text }) =>
        Effect.gen(function* () {
          const promptId = promptOf(turn);
          if (promptId === undefined) return;
          const sessionId = yield* sessionIdOf(providerThread);
          // Look through steers and earlier restart attempts, only as far as the last root prompt.
          const recent = yield* OpenCode2Client.paginate(
            { sessionID: Session.ID.make(sessionId), order: "desc" as const, limit: 8 },
            client.message.list,
          ).pipe(
            Stream.filter((message) => message.type === "user"),
            Stream.takeUntil(
              (message) =>
                !message.id.startsWith("msg_t3_steer_") &&
                !message.id.includes(":message:restart-continuation:"),
            ),
            Stream.runCollect,
          );
          return recent.some(
            (message) =>
              message.id === promptId ||
              (message.id.includes(":message:restart-continuation:") &&
                message.text.includes(text)),
          );
        }).pipe(
          Effect.timeout(ACTIVE_CHECK_TIMEOUT),
          Effect.orElseSucceed(() => undefined),
        ),
      readThreadSnapshot: ({ providerThread }) =>
        Effect.gen(function* () {
          const sessionId = yield* sessionIdOf(providerThread);
          return yield* snapshotOf(providerThread, sessionId);
        }).pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver,
                  providerThreadId: providerThread.id,
                  cause,
                }),
          ),
        ),
      rollbackThread: (rollbackInput) =>
        Effect.gen(function* () {
          const { providerThread, target } = rollbackInput;
          const sessionId = yield* sessionIdOf(providerThread);
          // A stopped run's end may still be on the stream, so `unsettled`
          // stays for the next turn to skip it.
          yield* ensureQuiet(sessionId, "roll back");
          // A session this runtime has not loaded yet is loaded the way a turn
          // would load it, which stops anything it still waits on. Requests it
          // stops end their run, so the server is asked again after that.
          if (!threads.has(sessionId)) {
            yield* runtime.resumeThread({ providerThread });
            yield* ensureQuiet(sessionId, "roll back");
          }
          const boundary = yield* boundaryAfter(
            rollbackInput.providerThreadTurns,
            providerThread.id,
            target.type === "provider_turn" ? target.providerTurn : undefined,
            yield* userMessages(sessionId),
          );
          if (boundary !== null) {
            yield* rollBackTo(sessionId, SessionMessage.ID.make(boundary));
          }
          // The snapshot's head is the last user message OpenCode kept.
          return yield* snapshotOf(providerThread, sessionId);
        }).pipe(
          exclusive(rollbackInput.providerThread),
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
          ),
        ),
      forkThread: (forkInput) =>
        Effect.gen(function* () {
          const source = forkInput.sourceProviderThread;
          const sourceId = yield* sessionIdOf(source);
          // OpenCode forks whatever history the source has, so a fork taken
          // while anything writes to it would copy a run half done.
          yield* ensureQuiet(sourceId, "fork");
          const selected =
            forkInput.providerTurnId === undefined
              ? undefined
              : forkInput.sourceProviderTurns?.find((turn) => turn.id === forkInput.providerTurnId);
          if (forkInput.providerTurnId !== undefined && selected === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode fork boundary turn ${forkInput.providerTurnId} was not found`,
            });
          }
          const before =
            selected === undefined
              ? null
              : yield* boundaryAfter(
                  forkInput.sourceProviderTurns ?? [],
                  source.id,
                  selected,
                  yield* userMessages(sourceId),
                );
          // A fork copies the source's history, model, location and rules; its
          // message ids are new, so it has no turns SSHCode could cut at yet.
          const forked = yield* client.session.fork({
            sessionID: Session.ID.make(sourceId),
            ...(before === null ? {} : { before: SessionMessage.ID.make(before) }),
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            id: idAllocator.derive.providerThread({ driver, nativeThreadId: forked.id }),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: forkInput.targetThreadId,
            ownerNodeId: forkInput.ownerNodeId ?? null,
            nativeThreadRef: ref(forked.id),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: {
              providerThreadId: source.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
            createdAt,
            updatedAt: createdAt,
          };
          // A fork keeps the source's location. The target thread usually
          // inherits that worktree too, but its first turn starts without a
          // resume, so a target in another worktree takes the session there now.
          const cwd = forkInput.runtimePolicy?.cwd;
          const state = register(providerThread, forked, cwd ?? forked.location.directory);
          // The fork runs the target thread's mode, not whatever the source ran.
          yield* writeRules(state, forkInput.runtimePolicy ?? state.policy);
          if (cwd != null && forked.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(forked.id),
              directory: AbsolutePath.make(cwd),
            });
          }
          return state.providerThread;
        }).pipe(
          exclusive(forkInput.sourceProviderThread),
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver,
                  providerThreadId: forkInput.sourceProviderThread.id,
                  cause,
                }),
          ),
        ),
    };
    return runtime;
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(OpenCode2ProviderCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSideChat: Effect.fn("OpenCode2Adapter.openSideChat")(function* (sideInput) {
      const sessionId = yield* sessionIdOf(sideInput.providerThread);
      const connection = yield* borrow.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Could not connect to OpenCode for the side question",
              cause,
            }),
        ),
      );
      return {
        kind: "btw" as const,
        ask: ({ prompt, onUpdate }) =>
          Effect.gen(function* () {
            // Native /btw is one-shot: every question previews the session's
            // settled history afresh, without earlier side questions. Generate
            // keeps its model, agent, tools and cache affinity, executes no tools,
            // writes no transcript and does not enter the main execution loop.
            const result = yield* connection.client.session.generate({
              sessionID: Session.ID.make(sessionId),
              prompt: [SIDE_QUESTION_INSTRUCTIONS, prompt.trim()].join("\n\n"),
            });
            const response = result.text.trim();
            // The native endpoint returns one answer, with no SSE text or activity.
            yield* onUpdate({ type: "text", text: response });
            return response;
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "OpenCode could not answer the side question with session.generate",
                  cause,
                }),
            ),
          ),
      } satisfies ProviderAdapter.ProviderAdapterV2SideChat;
    }),
    // The session borrows the instance's server for as long as it is open, so a
    // spawned server is not idle-stopped under a long tool call.
    openSession: (input) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        const connection = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        return yield* openSession(input, { connection, scope });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      ),
  });
});
