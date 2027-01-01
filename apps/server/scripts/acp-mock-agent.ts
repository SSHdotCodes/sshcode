#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import * as EffectAcpAgent from "effect-acp/agent";
import * as AcpError from "effect-acp/errors";
import * as AcpSchema from "effect-acp/schema";
import type * as AcpCompat from "effect-acp/compat";

import { QA_MODELS, qaActionPrompt, qaConfigOptions } from "./qaFixture.ts";

import { qaJobRequest, qaTeamRequest, qaTeamTasks } from "./qaTeam.ts";

import { beginAcpMockPrompt, makeQaDelays } from "./acpMockCancellationState.ts";

const omitInitializeModelState = process.env.T3_ACP_OMIT_INITIALIZE_MODEL_STATE === "1";
const hangCloseSession = process.env.T3_ACP_HANG_CLOSE_SESSION === "1";
const decodeQaMcpCall = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);
const decodeQaEdit = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
      content: Schema.String,
      commit: Schema.optional(Schema.Boolean),
    }),
  ),
);
const qaFixture = Boolean(process.env.T3CODE_QA_SANDBOX) && process.env.T3CODE_QA_FIXTURE === "1";
const qaSteering =
  qaFixture && process.argv.includes("--qa-steering")
    ? process.argv[process.argv.indexOf("--qa-steering") + 1]
    : undefined;
const requestLogPath = process.env.T3_ACP_REQUEST_LOG_PATH;
if (process.env.T3_ACP_ENV_LOG_PATH) {
  NodeFS.writeFileSync(
    process.env.T3_ACP_ENV_LOG_PATH,
    JSON.stringify(Object.keys(process.env).filter((key) => key.startsWith("T3_ACP_MCP_"))),
  );
}
const exitLogPath = process.env.T3_ACP_EXIT_LOG_PATH;
const antigravityProfile = process.env.T3_ACP_ANTIGRAVITY === "1";
const antigravityWakeSteer = process.env.T3_ACP_ANTIGRAVITY_WAKE_STEER === "1";
const antigravityThoughtLevel = process.env.T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL === "1";
const antigravityResumeThoughtLevel = process.env.T3_ACP_RESUME_THOUGHT_LEVEL;
const advertisedCommandNames = (process.env.T3_ACP_AVAILABLE_COMMANDS ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const loadedCommandNames = process.env.T3_ACP_LOADED_COMMANDS?.split(",").filter(Boolean);
const emitToolCalls = process.env.T3_ACP_EMIT_TOOL_CALLS === "1";
const emitInterleavedAssistantToolCalls =
  process.env.T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS === "1";
const emitV2Fidelity = process.env.T3_ACP_EMIT_V2_FIDELITY === "1";
const emitNotice = process.env.T3_ACP_EMIT_NOTICE === "1";
const vibeRetryOutcome = process.env.T3_ACP_VIBE_RETRY_OUTCOME;
/** Grok session updates to send, as JSON, before the prompt ends with `T3_ACP_XAI_STOP_REASON`. */
const xaiSessionUpdates = process.env.T3_ACP_XAI_SESSION_UPDATES;
const decodeXaiSessionUpdates = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
);
const emitGenericToolPlaceholders = process.env.T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS === "1";
const emitPostSettleMonitorFlow = process.env.T3_ACP_EMIT_POST_SETTLE_MONITOR_FLOW === "1";
const emitInTurnTaskOutputThenLateDuplicate =
  process.env.T3_ACP_EMIT_IN_TURN_TASKOUTPUT_THEN_LATE_DUPLICATE === "1";
const injectedReportTriggerPath = process.env.T3_ACP_INJECTED_REPORT_TRIGGER_PATH;
const emitBackgroundToolDuringAnswer =
  process.env.T3_ACP_EMIT_BACKGROUND_TOOL_DURING_ANSWER === "1";
const emitAskQuestion = process.env.T3_ACP_EMIT_ASK_QUESTION === "1";
const emitElicitation = process.env.T3_ACP_EMIT_ELICITATION === "1";
const elicitationSchema = process.env.T3_ACP_ELICITATION_SCHEMA;
const decodeElicitationSchema = Schema.decodeUnknownSync(
  Schema.fromJsonString(AcpSchema.ElicitationSchema),
);
const elicitationResponseLogPath = process.env.T3_ACP_ELICITATION_RESPONSE_LOG_PATH;
const emitMcpToolApprovalElicitation =
  process.env.T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION === "1";
const emitUrlElicitation = process.env.T3_ACP_EMIT_URL_ELICITATION === "1";
const emitXAiAskUserQuestion = process.env.T3_ACP_EMIT_XAI_ASK_USER_QUESTION === "1";
const emitXAiExitPlanMode = process.env.T3_ACP_EMIT_XAI_EXIT_PLAN_MODE === "1";
const emitXAiPlanMdWrite = process.env.T3_ACP_EMIT_XAI_PLAN_MD_WRITE === "1";
const emitXAiPromptCompleteThenHang = process.env.T3_ACP_EMIT_XAI_PROMPT_COMPLETE_THEN_HANG === "1";
const emitXAiRateLimitThenHang = process.env.T3_ACP_EMIT_XAI_RATE_LIMIT_THEN_HANG === "1";
const emitXAiAskUserQuestionThenHang =
  process.env.T3_ACP_EMIT_XAI_ASK_USER_QUESTION_THEN_HANG === "1";
const emitContentThenHang = process.env.T3_ACP_EMIT_CONTENT_THEN_HANG === "1";
const emitPlanThenHang = process.env.T3_ACP_EMIT_PLAN_THEN_HANG === "1";
const emitActiveToolThenHang = process.env.T3_ACP_EMIT_ACTIVE_TOOL_THEN_HANG === "1";
const emitGrokMonitorPostTurnPoll = process.env.T3_ACP_EMIT_GROK_MONITOR_POST_TURN_POLL === "1";
const emitGrokBackgroundTaskStarted = process.env.T3_ACP_EMIT_GROK_BACKGROUND_TASK_STARTED === "1";
const emitGrokTasksEndingMidTurn = process.env.T3_ACP_EMIT_GROK_TASKS_ENDING_MID_TURN === "1";
const omitGrokLateReReports = process.env.T3_ACP_OMIT_GROK_LATE_REREPORTS === "1";
const emitForeignSessionUpdates = process.env.T3_ACP_EMIT_FOREIGN_SESSION_UPDATES === "1";
const waitForResumeRelease = process.env.T3_ACP_WAIT_FOR_RESUME_RELEASE === "1";
const completeFirstPromptOnCancel = process.env.T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL === "1";
const floodStderr = process.env.T3_ACP_FLOOD_STDERR === "1";
const agentVersion = process.env.T3_ACP_AGENT_VERSION ?? "0.0.0";
const hangPromptForever = process.env.T3_ACP_HANG_PROMPT_FOREVER === "1";
const emitTrackedToolCallKindThenHang = process.env.T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG;
// Sends fs/write_text_file for this path, then fs/read_text_file, at the start of
// each prompt whatever the client advertised, and appends each outcome as a JSON
// line to T3_ACP_CLIENT_FS_PROBE_LOG_PATH.
const clientFsProbePath = process.env.T3_ACP_CLIENT_FS_PROBE_PATH;
const clientFsProbeLogPath = process.env.T3_ACP_CLIENT_FS_PROBE_LOG_PATH;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const hangAfterPermission = process.env.T3_ACP_HANG_AFTER_PERMISSION === "1";
const hangFirstPromptForever = process.env.T3_ACP_HANG_FIRST_PROMPT_FOREVER === "1";
const emitLateUpdateAfterCancel = process.env.T3_ACP_EMIT_LATE_UPDATE_AFTER_CANCEL === "1";
const emitTaskBackgroundedAfterCancel =
  process.env.T3_ACP_EMIT_TASK_BACKGROUNDED_AFTER_CANCEL === "1";
const residualCallbackResponseLogPath = process.env.T3_ACP_RESIDUAL_CALLBACK_RESPONSE_LOG_PATH;
const residualCallbackTriggerPath = process.env.T3_ACP_RESIDUAL_CALLBACK_TRIGGER_PATH;
const exitAfterResidualCallbacks = process.env.T3_ACP_EXIT_AFTER_RESIDUAL_CALLBACKS === "1";
const emitRunningCommandThenHang = process.env.T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG === "1";
const emitRunningCommandThenHangOnFirstPrompt =
  process.env.T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG_FIRST_PROMPT === "1";
const emitEmptySuccessfulBash = process.env.T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH === "1";
const emitEmptySuccessfulBashThenHang =
  process.env.T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG === "1";
const exitOnCancel = process.env.T3_ACP_EXIT_ON_CANCEL === "1";
const runningCommandIgnoresTerm = process.env.T3_ACP_RUNNING_COMMAND_IGNORE_TERM === "1";
const runningCommandPidPath = process.env.T3_ACP_RUNNING_COMMAND_PID_PATH;
const runningCommandSeparateSession = process.env.T3_ACP_RUNNING_COMMAND_SEPARATE_SESSION === "1";
const exitAfterRunningCommandLaunch = process.env.T3_ACP_EXIT_AFTER_RUNNING_COMMAND_LAUNCH === "1";
const omitXAiPromptCompleteStopReason =
  process.env.T3_ACP_OMIT_XAI_PROMPT_COMPLETE_STOP_REASON === "1";
const failLoadSession = process.env.T3_ACP_FAIL_LOAD_SESSION === "1";
const failLoadSessionAfterConfigReplay =
  process.env.T3_ACP_FAIL_LOAD_SESSION_AFTER_CONFIG_REPLAY === "1";
const emitLoadReplay = process.env.T3_ACP_EMIT_LOAD_REPLAY === "1";
const hangLoadSessionAfterReplay = process.env.T3_ACP_HANG_LOAD_SESSION_AFTER_REPLAY === "1";
const loadReplyDelayMs = Number(process.env.T3_ACP_LOAD_REPLY_DELAY_MS ?? "0");
// While the load reply is delayed, one more replay update this often, like a long history.
const loadReplayIntervalMs = Number(process.env.T3_ACP_LOAD_REPLAY_INTERVAL_MS ?? "0");
const loadNeverReplies = process.env.T3_ACP_LOAD_NEVER_REPLIES === "1";
const rejectPromptUntilLoaded = process.env.T3_ACP_REJECT_PROMPT_UNTIL_LOADED === "1";
const delayLoadSessionAfterReplay = process.env.T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY === "1";
const loadSessionDelayMs = Number(process.env.T3_ACP_LOAD_SESSION_DELAY_MS ?? "5000");
const emitStaleXAiPromptCompleteBeforeSecondHang =
  process.env.T3_ACP_EMIT_STALE_XAI_PROMPT_COMPLETE_BEFORE_SECOND_HANG === "1";
const emitOverlappingXAiPromptCompleteOutOfOrder =
  process.env.T3_ACP_EMIT_OVERLAPPING_XAI_PROMPT_COMPLETE_OUT_OF_ORDER === "1";
const failPrompt = process.env.T3_ACP_FAIL_PROMPT === "1";
/** Hermes explains a failed turn in this reply, then fails the prompt without a reason. */
const hermesFailedReply = process.env.T3_ACP_HERMES_FAILED_REPLY;
// JSON for the `data` of an "Internal error" response to `session/new`, as
// Antigravity sends when its runtime cannot reach its local harness.
const newSessionErrorData =
  process.env.T3_ACP_NEW_SESSION_ERROR_DATA === undefined
    ? undefined
    : Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
        process.env.T3_ACP_NEW_SESSION_ERROR_DATA,
      );
const failPromptOrdinal = Number(process.env.T3_ACP_FAIL_PROMPT_ORDINAL);
// Context sizes reported by prompt n (1-based) as a usage_update; empty entries send none.
const usageUsedTokensByPrompt = (process.env.T3_ACP_USAGE_USED_TOKENS ?? "").split(",");
// Prompts (1-based) answered with stopReason "refusal" or "cancelled".
const promptOrdinals = (name: string) =>
  new Set((process.env[name] ?? "").split(",").filter(Boolean).map(Number));
const refusePromptOrdinals = promptOrdinals("T3_ACP_REFUSE_PROMPT_ORDINALS");
const cancelPromptOrdinals = promptOrdinals("T3_ACP_CANCEL_PROMPT_ORDINALS");
const compactionPromptOrdinals = new Set(
  (process.env.T3_ACP_COMPACTION_PROMPT_ORDINALS ?? "").split(",").map(Number),
);
const failSetConfigOption = process.env.T3_ACP_FAIL_SET_CONFIG_OPTION === "1";
const failSetModeConfigOption = process.env.T3_ACP_FAIL_SET_MODE_CONFIG_OPTION === "1";
const exitOnSetConfigOption = process.env.T3_ACP_EXIT_ON_SET_CONFIG_OPTION === "1";
const omitModelConfigOption = process.env.T3_ACP_OMIT_MODEL_CONFIG_OPTION === "1";
const emitEmptyDefaultAgentOption = process.env.T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION === "1";
const promptResponseText = process.env.T3_ACP_PROMPT_RESPONSE_TEXT;
const decodeResponseChunks = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const responseChunks = process.env.T3_ACP_PROMPT_RESPONSE_CHUNKS;
const replayChunks = process.env.T3_ACP_REPLAY_RESPONSE_CHUNKS;
const initialGrokReasoningEffort =
  process.env.T3_ACP_INITIAL_GROK_REASONING_EFFORT?.trim() || undefined;
const promptDelayMs = Number(process.env.T3_ACP_PROMPT_DELAY_MS ?? "0");
/** From this prompt on the agent takes its prompts and never answers, and logs each it holds. */
const holdFromPrompt = Number(process.env.T3_ACP_HOLD_FROM_PROMPT ?? "Infinity");
const terminalOutputBytes = Number(process.env.T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES ?? "0");
const supportsSessionLifecycle = process.env.T3_ACP_SESSION_LIFECYCLE === "1";
const supportsAcpMcp = qaFixture || process.env.T3_ACP_MCP_ACP === "1";
const supportsV2Management = process.env.T3_ACP_V2_MANAGEMENT === "1";
const omitSessionListHandler = process.env.T3_ACP_OMIT_SESSION_LIST_HANDLER === "1";
const advertisedAuthMethodId = process.env.T3_ACP_AUTH_METHOD_ID?.trim();
const initializeAuthMethodId =
  advertisedAuthMethodId ?? (supportsSessionLifecycle ? "test" : undefined);
const requiresAuthentication = process.env.T3_ACP_REQUIRE_AUTH === "1";
const commandAdvertisementDelayMs = Number(
  process.env.T3_ACP_COMMAND_ADVERTISEMENT_DELAY_MS ?? "-1",
);
const permissionOptionIds = {
  allowOnce: process.env.T3_ACP_ALLOW_ONCE_OPTION_ID ?? "allow-once",
  allowAlways: process.env.T3_ACP_ALLOW_ALWAYS_OPTION_ID ?? "allow-always",
  rejectOnce: process.env.T3_ACP_REJECT_ONCE_OPTION_ID ?? "reject-once",
};
const omitAllowAlways = process.env.T3_ACP_OMIT_ALLOW_ALWAYS === "1";
const permissionRequestCount = Math.max(
  1,
  Number(process.env.T3_ACP_PERMISSION_REQUEST_COUNT ?? "1") || 1,
);
// A QA sandbox runs many chats, each with its own mock process. Message ids are scoped by the
// session id, so a shared one would let the chats overwrite each other's replies.
const sessionId = qaFixture
  ? `mock-session-${process.pid}-${process.hrtime.bigint().toString(36)}`
  : "mock-session-1";

let currentModeId = qaFixture
  ? "code"
  : antigravityProfile
    ? (process.env.T3_ACP_INITIAL_MODE ?? "default")
    : "ask";
let currentModelId = qaFixture
  ? QA_MODELS[0]!.value
  : antigravityProfile
    ? "gemini-test-low"
    : "default";
let currentAntigravityThoughtLevel = "high";
let parameterizedModelPicker = false;
let currentReasoning = "medium";
let currentContext = "272k";
let currentFast = false;
let currentSpeed = "standard";
let currentAgent = "";
let authenticated = !requiresAuthentication;
let promptCount = 0;
let overlappingFirstPromptId: string | undefined;
const cancelledSessions = new Set<string>();
const sessionsLoading = new Set<string>();
let configuredProvider: AcpSchema.ProviderCurrentConfig | null = null;

function promptIdFromRequestMeta(
  request: Pick<AcpSchema.PromptRequest, "_meta">,
): string | undefined {
  const meta = request._meta;
  if (meta === null || typeof meta !== "object") {
    return undefined;
  }
  const promptId = meta.promptId ?? meta.requestId;
  return typeof promptId === "string" && promptId.length > 0 ? promptId : undefined;
}

/** QA fixtures react to a word anywhere in the prompt; SSHCode adds context around the typed text. */
/** "qa:markdown": a table and a Markdown fence, for checking how replies render and copy. */
const QA_MARKDOWN_REPLY = [
  "Here is a summary table and a draft README.",
  "",
  "| Machine | Chats | Status |",
  "| :-- | --: | :-: |",
  "| Mac | 12 | Online |",
  "| Tower | 7 | Asleep |",
  "",
  "```md",
  "# Release notes",
  "",
  "- **Row details** you can turn off",
  "- Recent searches",
  "",
  "> Saved on this device.",
  "```",
].join("\n");

/** "qa:stream-table": a table of 60 rows with links and code, for checking one while it is written. */
const QA_LONG_TABLE = [
  "Every file I looked at:",
  "",
  "| File | Lines | What it does | Checked |",
  "| :-- | --: | :-- | :-: |",
  ...Array.from(
    { length: 60 },
    (_, row) =>
      `| [module-${row + 1}.ts](https://example.com/module-${row + 1}) | ${(row * 137) % 900} | Keeps \`state${row}\` and **tells** the ${row % 7 === 0 ? "window, the phone and every other computer that shows it" : "window"} | ${row % 3 === 0 ? "yes" : "no"} |`,
  ),
  "",
  "That is all of them.",
].join("\n");

function promptMentions(prompt: AcpSchema.PromptRequest["prompt"], word: string): boolean {
  return prompt.some(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(word),
  );
}

const promptText = (prompt: AcpSchema.PromptRequest["prompt"]) =>
  prompt.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/** "qa:say <text>": the rest of the line as the reply, "\\n" for a new line, to look at any Markdown. */
const qaSaid = (prompt: AcpSchema.PromptRequest["prompt"]) =>
  /qa:say (.+)/.exec(promptText(prompt))?.[1]?.replaceAll("\\n", "\n");

function qaDelegateOptions(prompt: AcpSchema.PromptRequest["prompt"]) {
  for (const part of prompt) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const match = /qa:delegate:([A-Za-z][\w-]{0,31}(?:,[A-Za-z][\w-]{0,31}){0,4})(:wait)?/.exec(
      part.text,
    );
    if (match) return { titles: match[1]!.split(","), wait: match[2] !== undefined };
  }
  return { titles: ["QA subagent"], wait: false };
}

/** The words after a fixture keyword, up to the end of its line: "qa:watch thread-1" → "thread-1". */
function promptArgument(prompt: AcpSchema.PromptRequest["prompt"], word: string): string {
  for (const part of prompt) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    const at = part.text.indexOf(word);
    if (at >= 0)
      return part.text
        .slice(at + word.length)
        .split("\n", 1)[0]!
        .trim();
  }
  return "";
}

function logExit(reason: string): void {
  if (!exitLogPath) {
    return;
  }
  NodeFS.appendFileSync(exitLogPath, `${reason}\n`, "utf8");
}

function writeJsonRpcNotification(method: string, params: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

function logResidualCallbackResponse(kind: string): void {
  if (!residualCallbackResponseLogPath) return;
  NodeFS.appendFileSync(residualCallbackResponseLogPath, `${kind}\n`, "utf8");
}

process.once("SIGTERM", () => {
  logExit("SIGTERM");
  process.exit(0);
});

process.once("SIGINT", () => {
  logExit("SIGINT");
  process.exit(0);
});

process.once("exit", (code) => {
  logExit(`exit:${code}`);
});

function configOptions(): ReadonlyArray<AcpSchema.SessionConfigOption> {
  if (qaFixture)
    return qaConfigOptions({
      model: currentModelId,
      reasoning: currentReasoning,
      context: currentContext,
      fast: currentFast,
      speed: currentSpeed,
      mode: currentModeId,
    });
  if (omitModelConfigOption) {
    return [];
  }
  if (antigravityProfile) {
    return [
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: antigravityModels.map((model) => ({ value: model.modelId, name: model.name })),
      },
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({ value: mode.id, name: mode.name })),
      },
      ...(antigravityThoughtLevel
        ? [
            {
              configId: "thought_level",
              name: "Thinking Level",
              category: "thought_level",
              type: "select" as const,
              currentValue: currentAntigravityThoughtLevel,
              options:
                currentModelId === "gemini-test-high"
                  ? [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" },
                    ]
                  : [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" },
                      { value: "xhigh", name: "Extra" },
                    ],
            },
          ]
        : []),
    ];
  }
  if (parameterizedModelPicker) {
    const baseOptions: Array<AcpSchema.SessionConfigOption> = [
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({
          value: mode.id,
          name: mode.name,
          ...(mode.description ? { description: mode.description } : {}),
        })),
      },
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: [
          { value: "default", name: "Auto" },
          { value: "composer-2", name: "Composer 2" },
          { value: "gpt-5.4", name: "GPT-5.4" },
          { value: "claude-opus-4-6", name: "Opus 4.6" },
        ],
      },
    ];

    switch (currentModelId) {
      case "gpt-5.4":
        return [
          ...baseOptions,
          {
            configId: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: currentReasoning,
            options: [
              { value: "none", name: "None" },
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "extra-high", name: "Extra High" },
            ],
          },
          {
            configId: "context",
            name: "Context",
            category: "model_config",
            type: "select",
            currentValue: currentContext,
            options: [
              { value: "272k", name: "272K" },
              { value: "1m", name: "1M" },
            ],
          },
          {
            configId: "fast",
            name: "Fast",
            category: "model_config",
            type: "select",
            currentValue: String(currentFast),
            options: [
              { value: "false", name: "Off" },
              { value: "true", name: "Fast" },
            ],
          },
        ];
      case "composer-2":
        return [
          ...baseOptions,
          {
            configId: "fast",
            name: "Fast",
            category: "model_config",
            type: "select",
            currentValue: String(currentFast),
            options: [
              { value: "false", name: "Off" },
              { value: "true", name: "Fast" },
            ],
          },
        ];
      case "claude-opus-4-6":
        return [
          ...baseOptions,
          {
            configId: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: currentReasoning,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
          {
            configId: "thinking",
            name: "Thinking",
            category: "model_config",
            type: "boolean",
            currentValue: true,
          },
        ];
      default:
        return baseOptions;
    }
  }

  return [
    // Mirrors GitHub Copilot, whose default agent is the empty-valued choice.
    ...(emitEmptyDefaultAgentOption
      ? [
          {
            configId: "agent",
            name: "Agent",
            category: "_agent",
            type: "select" as const,
            currentValue: currentAgent,
            options: [
              { value: "", name: "Copilot" },
              { value: "example", name: "example" },
            ],
          },
        ]
      : []),
    {
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select" as const,
      currentValue: currentModeId,
      options: availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    },
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: currentModelId,
      options: [
        { value: "default", name: "Auto" },
        { value: "composer-2", name: "Composer 2" },
        { value: "composer-2[fast=true]", name: "Composer 2 Fast" },
        { value: "gpt-5.3-codex[reasoning=medium,fast=false]", name: "Codex 5.3" },
      ],
    },
  ];
}

function modelConfigOptionsFor(modelId: string): ReadonlyArray<AcpSchema.SessionConfigOption> {
  const previousModelId = currentModelId;
  try {
    currentModelId = modelId;
    return configOptions().filter(
      (option) => option.category !== "mode" && option.category !== "model",
    );
  } finally {
    currentModelId = previousModelId;
  }
}

function availableModels(): ReadonlyArray<{
  readonly value: string;
  readonly name: string;
  readonly configOptions: ReadonlyArray<AcpSchema.SessionConfigOption>;
}> {
  if (qaFixture)
    return QA_MODELS.map((model) => ({
      ...model,
      configOptions: modelConfigOptionsFor(model.value),
    }));
  return [
    { value: "default", name: "Auto" },
    { value: "composer-2", name: "Composer 2" },
    { value: "gpt-5.4", name: "GPT-5.4" },
    { value: "claude-opus-4-6", name: "Opus 4.6" },
  ].map((model) => ({
    value: model.value,
    name: model.name,
    configOptions: modelConfigOptionsFor(model.value),
  }));
}

const antigravityModels = [
  { modelId: "gemini-test-low", name: "Gemini Test Low" },
  { modelId: "gemini-test-high", name: "Gemini Test High" },
] satisfies ReadonlyArray<AcpCompat.ModelInfo>;

const availableModes: ReadonlyArray<AcpCompat.SessionMode> = antigravityProfile
  ? [
      { id: "default", name: "Default" },
      { id: "auto_edit", name: "Auto edit" },
      { id: "yolo", name: "YOLO" },
    ]
  : [
      {
        id: "ask",
        name: "Ask",
        description: "Request permission before making any changes",
      },
      {
        id: "architect",
        name: "Architect",
        description: "Design and plan software systems without implementation",
      },
      {
        id: "code",
        name: "Code",
        description: "Write and modify code with full tool access",
      },
    ];

function modeState(): AcpCompat.SessionModeState {
  return {
    currentModeId,
    availableModes,
  };
}

// Mirrors the real Grok ACP: it advertises versioned model ids, never the CLI's own
// "grok-build" product name. Native helper model switching has its own v1 fixture.
const grokAcpModels: ReadonlyArray<AcpCompat.ModelInfo> = [
  {
    modelId: "grok-4.6",
    name: "Grok 4.6",
    _meta: {
      totalContextTokens: 500_000,
      supportsReasoningEffort: true,
      reasoningEffort: initialGrokReasoningEffort ?? "high",
      reasoningEfforts: [
        { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
        { id: "high", value: "high", label: "High Effort", default: true },
        { id: "low", value: "low", label: "Low Effort", default: false },
      ],
    },
  },
  { modelId: "grok-mock-alt", name: "Grok Mock Alt" },
];

function modelState(): AcpCompat.SessionModelState {
  if (antigravityProfile) {
    return { currentModelId, availableModels: antigravityModels };
  }
  const modelId = grokAcpModels.some((model) => model.modelId === currentModelId)
    ? currentModelId
    : "grok-4.6";
  return {
    currentModelId: modelId,
    availableModels: grokAcpModels,
  };
}

const program = Effect.gen(function* () {
  const agent = yield* EffectAcpAgent.AcpAgent;
  let qaMcpServerId: string | undefined;
  let sessionCwd = process.cwd();
  const captureQaSession = (request: {
    readonly cwd?: string;
    readonly mcpServers?: ReadonlyArray<unknown>;
  }) => {
    if (typeof request.cwd === "string" && request.cwd.length > 0) sessionCwd = request.cwd;
    const server = request.mcpServers?.find(
      (candidate): candidate is { readonly serverId: string } =>
        typeof candidate === "object" &&
        candidate !== null &&
        "serverId" in candidate &&
        typeof candidate.serverId === "string",
    );
    if (qaFixture && server !== undefined) qaMcpServerId = server.serverId;
  };
  const resumeRelease = yield* Deferred.make<void>();
  const nativeCancelRequested = yield* Deferred.make<void>();
  const nativeCancelRelease = yield* Deferred.make<void>();
  const wakeReplyEnded = yield* Deferred.make<void>();
  const steerResponseReleased = yield* Deferred.make<void>();
  const heldQaSessions = new Set<string>();
  const qaDelays = makeQaDelays(cancelledSessions);
  const sayAntigravity = (targetSessionId: string, text: string) =>
    agent.client.sessionUpdate({
      sessionId: targetSessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
  const antigravityUsage = (targetSessionId: string) =>
    agent.client.sessionUpdate({
      sessionId: targetSessionId,
      update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
    });
  const publishAntigravityCommands = (targetSessionId: string) =>
    agent.client.sessionUpdate({
      sessionId: targetSessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "plan", description: "Plan a task", input: { hint: "task" } },
          { name: "logout", description: "Sign out" },
        ],
      },
    });

  const finishPrompt = (
    targetSessionId: string,
    stopReason: AcpSchema.StopReason,
    _meta?: NonNullable<AcpSchema.PromptResponse["_meta"]>,
  ) =>
    agent.client
      .sessionUpdate({
        sessionId: targetSessionId,
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason,
          ...(_meta === undefined ? {} : { _meta }),
        },
      })
      .pipe(Effect.as(_meta === undefined ? {} : { _meta }));

  yield* agent.handleInitialize((request) =>
    Effect.gen(function* () {
      if (floodStderr) {
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              process.stderr.write("stderr".repeat(350_000), () => resolve());
            }),
        );
      }
      parameterizedModelPicker = request.capabilities?._meta?.parameterizedModelPicker === true;
      return {
        protocolVersion: 2,
        info: { name: "t3-acp-mock-agent", version: agentVersion },
        ...(omitInitializeModelState
          ? {}
          : {
              _meta: {
                modelState: modelState(),
                ...(qaSteering ? { steering: { supported: true } } : {}),
              },
            }),
        capabilities: {
          session: {
            ...(supportsSessionLifecycle ? { fork: {}, additionalDirectories: {} } : {}),
            ...(supportsV2Management ? { delete: {} } : {}),
            ...(supportsAcpMcp ? { mcp: { acp: {} } } : {}),
          },
          ...(supportsV2Management ? { providers: {} } : {}),
        },
        ...(initializeAuthMethodId
          ? {
              authMethods: [
                {
                  type: "agent" as const,
                  methodId: initializeAuthMethodId,
                  name: "Mock agent authentication",
                },
              ],
            }
          : {}),
      };
    }),
  );

  // Mirrors the real Antigravity agent: the API key method reads
  // GEMINI_API_KEY from the process environment and rejects when it is missing.
  yield* agent.handleAuthenticate((request) =>
    Effect.gen(function* () {
      if (antigravityProfile) {
        if (
          request.methodId !== "oauth-personal" &&
          !(request.methodId === "gemini-api-key" && process.env.GEMINI_API_KEY)
        ) {
          return yield* AcpError.AcpRequestError.invalidParams(
            `Mock Antigravity rejected auth method ${request.methodId}.`,
          );
        }
      } else if (advertisedAuthMethodId && request.methodId !== advertisedAuthMethodId) {
        return yield* AcpError.AcpRequestError.invalidParams(
          `Unknown mock authentication method: ${request.methodId}`,
        );
      }
      authenticated = true;
      return {};
    }),
  );
  if (antigravityProfile) {
    yield* agent.handleLogout(() => Effect.succeed({}));
  }

  yield* agent.handleLogout(() =>
    Effect.sync(() => {
      authenticated = false;
      return {};
    }),
  );

  const requireAuthentication = Effect.fn("acpMockAgent.requireAuthentication")(function* () {
    if (!authenticated) {
      return yield* AcpError.AcpRequestError.authRequired();
    }
  });

  yield* agent.handleCreateSession((request) =>
    Effect.gen(function* () {
      captureQaSession(request);
      yield* requireAuthentication();
      if (newSessionErrorData !== undefined) {
        return yield* AcpError.AcpRequestError.internalError("Internal error", newSessionErrorData);
      }
      if (antigravityProfile) {
        yield* publishAntigravityCommands(sessionId);
      }
      if (commandAdvertisementDelayMs >= 0) {
        yield* Effect.sleep(`${commandAdvertisementDelayMs} millis`).pipe(
          Effect.andThen(
            agent.client.sessionUpdate({
              sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [
                  {
                    name: "review",
                    description: "Review the current changes",
                    input: { type: "text", hint: "focus" },
                  },
                  {
                    name: "$workspace-skill",
                    description: "Run the workspace skill",
                    input: null,
                  },
                ],
              },
            }),
          ),
          Effect.forkDetach,
        );
      }
      if (advertisedCommandNames.length > 0) {
        yield* agent.client.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: advertisedCommandNames.map((name) => ({ name, description: name })),
          },
        });
      }
      return {
        sessionId,
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleResumeSession((request) =>
    Effect.gen(function* () {
      captureQaSession(request);
      yield* requireAuthentication();
      if (replayChunks !== undefined) emitLoadReplayNotifications(request.sessionId);
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "native-resume-started" },
        },
      });
      if (waitForResumeRelease) {
        yield* Deferred.await(resumeRelease);
      }
      if (antigravityProfile) {
        if (antigravityResumeThoughtLevel) {
          currentAntigravityThoughtLevel = antigravityResumeThoughtLevel;
        }
        yield* publishAntigravityCommands(request.sessionId);
      }
      return {
        modes: modeState(),
        ...(process.env.T3_ACP_OMIT_RESUME_MODELS === "1" ? {} : { models: modelState() }),
        configOptions: configOptions(),
        _meta: { nativeResume: true },
      };
    }),
  );

  function emitLoadReplayNotifications(requestedSessionId: string) {
    writeJsonRpcNotification("session/update", {
      _meta: { isReplay: true },
      sessionId: requestedSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "replay-tool-1",
        title: "Replay tool",
        kind: "search",
        status: "completed",
      },
    });
    for (const text of replayChunks === undefined
      ? ["replayed assistant text"]
      : decodeResponseChunks(replayChunks)) {
      writeJsonRpcNotification("session/update", {
        _meta: { isReplay: true },
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "mock-agent-message",
          content: { type: "text", text },
        },
      });
    }
  }

  yield* agent.handleLoadSession((request) =>
    Effect.gen(function* () {
      captureQaSession(request);
      const requestedSessionId = String(request.sessionId ?? sessionId);
      sessionsLoading.add(requestedSessionId);
      if (loadedCommandNames !== undefined) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: loadedCommandNames.map((name) => ({ name, description: name })),
          },
        });
      }
      if (process.env.T3_ACP_DISCONNECT_ON_LOAD === "1") process.exit(1);
      if (failLoadSession) {
        return yield* AcpError.AcpRequestError.internalError("Mock load session failure");
      }
      if (failLoadSessionAfterConfigReplay) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              {
                configId: "candidate-only",
                name: "Candidate only",
                type: "boolean",
                currentValue: true,
              },
            ],
          },
        });
        return yield* AcpError.AcpRequestError.internalError(
          "Mock load session failure after config replay",
        );
      }
      if (hangLoadSessionAfterReplay || delayLoadSessionAfterReplay) {
        emitLoadReplayNotifications(requestedSessionId);
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "mock-user-message",
            content: { type: "text", text: "replay-tail" },
          },
        });
        yield* Effect.sleep(loadSessionDelayMs);
        return {
          configOptions: configOptions(),
        };
      }
      if (emitLoadReplay) {
        emitLoadReplayNotifications(requestedSessionId);
      }
      yield* agent.client.sessionUpdate({
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "mock-user-message",
          content: { type: "text", text: "replay" },
        },
      });
      if (loadNeverReplies) {
        return yield* Effect.never;
      }
      if (Number.isFinite(loadReplyDelayMs) && loadReplyDelayMs > 0) {
        const step = loadReplayIntervalMs > 0 ? loadReplayIntervalMs : loadReplyDelayMs;
        for (let waited = 0; waited < loadReplyDelayMs; waited += step) {
          yield* Effect.sleep(`${step} millis`);
          if (step === loadReplyDelayMs) continue;
          yield* agent.client.sessionUpdate({
            _meta: { isReplay: true },
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `mock-replay-${waited}`,
              content: { type: "text", text: "replayed history" },
            },
          });
        }
      }
      sessionsLoading.delete(requestedSessionId);
      return {
        configOptions: configOptions(),
      };
    }),
  );

  if (!omitSessionListHandler) {
    yield* agent.handleListSessions((request) =>
      Effect.gen(function* () {
        yield* requireAuthentication();
        return {
          sessions: [
            {
              sessionId,
              cwd: request.cwd ?? process.cwd(),
              title: "Mock session",
              updatedAt: "1970-01-01T00:00:00.000Z",
            },
          ],
        };
      }),
    );
  }

  yield* agent.handleForkSession((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {
        sessionId: `${request.sessionId}-fork`,
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleCloseSession(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      if (hangCloseSession) {
        return yield* Effect.never;
      }
      return {};
    }),
  );

  yield* agent.handleDeleteSession(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {};
    }),
  );

  yield* agent.handleListProviders(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {
        providers: [
          {
            providerId: "mock-provider",
            supported: ["openai", "anthropic"],
            required: false,
            current: configuredProvider,
          },
        ],
      };
    }),
  );

  yield* agent.handleSetProvider((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      configuredProvider = { apiType: request.apiType, baseUrl: request.baseUrl };
      return {};
    }),
  );

  yield* agent.handleDisableProvider(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      configuredProvider = null;
      return {};
    }),
  );

  yield* agent.handleSetSessionConfigOption((request) =>
    Effect.gen(function* () {
      if (exitOnSetConfigOption) {
        return yield* Effect.sync(() => {
          process.exit(7);
        });
      }
      if (failSetConfigOption || (failSetModeConfigOption && request.configId === "mode")) {
        return yield* AcpError.AcpRequestError.invalidParams(
          "Mock invalid params for session/set_config_option",
          {
            method: "session/set_config_option",
            params: request,
          },
        );
      }
      if (request.configId === "mode" && typeof request.value === "string") {
        currentModeId = request.value;
      }
      if (request.configId === "model" && typeof request.value === "string") {
        currentModelId = request.value;
        if (antigravityProfile && antigravityThoughtLevel) {
          currentAntigravityThoughtLevel = request.value === "gemini-test-high" ? "medium" : "high";
        }
      }
      if (request.configId === "thought_level" && typeof request.value === "string") {
        currentAntigravityThoughtLevel = request.value;
      }
      if (request.configId === "agent" && typeof request.value === "string") {
        currentAgent = request.value;
      }
      if (request.configId === "reasoning" && typeof request.value === "string") {
        currentReasoning = request.value;
      }
      if (request.configId === "context" && typeof request.value === "string") {
        currentContext = request.value;
      }
      if (request.configId === "fast") {
        currentFast = request.value === true || request.value === "true";
      }
      if (qaFixture && request.configId === "speed") {
        currentSpeed = request.value === "fast" ? "fast" : "standard";
      }
      return {
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleCancel(({ sessionId }) =>
    Effect.gen(function* () {
      const cancelledSessionId = String(sessionId ?? "mock-session-1");
      cancelledSessions.add(cancelledSessionId);
      if (qaFixture) yield* qaDelays.cancel(cancelledSessionId);
      if (exitOnCancel) {
        return yield* Effect.sync(() => process.exit(0));
      }
      if (completeFirstPromptOnCancel) {
        yield* Deferred.succeed(nativeCancelRequested, undefined);
        yield* agent.client.sessionUpdate({
          sessionId: cancelledSessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "native-cancel-received" },
          },
        });
      }
      if (emitLateUpdateAfterCancel) {
        yield* Effect.sleep("50 millis");
        yield* Effect.sync(() => {
          writeJsonRpcNotification("session/update", {
            sessionId: cancelledSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "mock-agent-message",
              content: { type: "text", text: "late after cancel" },
            },
          });
        });
      }
      if (emitTaskBackgroundedAfterCancel) {
        // Grok cancel-as-detach: the foreground command is re-run as a
        // background task that later completes on its own.
        yield* Effect.sync(() => {
          writeJsonRpcNotification("_x.ai/task_backgrounded", {
            sessionId: cancelledSessionId,
            update: {
              sessionUpdate: "task_backgrounded",
              tool_call_id: "task-bg-1",
              task_id: "task-bg-1",
              command: "sleep 30",
            },
          });
        });
        yield* Effect.sleep("1200 millis")
          .pipe(
            Effect.andThen(
              Effect.sync(() => {
                writeJsonRpcNotification("_x.ai/task_completed", {
                  sessionId: cancelledSessionId,
                  update: {
                    sessionUpdate: "task_completed",
                    task_snapshot: { task_id: "task-bg-1", command: "sleep 30" },
                  },
                });
              }),
            ),
          )
          .pipe(Effect.forkDetach);
      }
    }),
  );

  yield* agent.handlePrompt((incoming) =>
    Effect.gen(function* () {
      const request = qaFixture
        ? { ...incoming, prompt: qaActionPrompt(incoming.prompt) }
        : incoming;
      const requestedSessionId = String(request.sessionId ?? sessionId);
      if (rejectPromptUntilLoaded && sessionsLoading.has(requestedSessionId)) {
        return yield* new AcpError.AcpRequestError({
          code: -32002,
          errorMessage: `Resource not found: ${requestedSessionId}`,
        });
      }
      beginAcpMockPrompt(cancelledSessions, requestedSessionId);
      promptCount += 1;
      if (promptCount >= holdFromPrompt) {
        if (requestLogPath)
          NodeFS.appendFileSync(requestLogPath, `{"held":"${request.sessionId}"}\n`);
        return yield* Effect.never;
      }
      if (antigravityWakeSteer) {
        if (promptCount === 1) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_fetch",
              kind: "execute",
              title: "Initial background command",
              status: "in_progress",
              rawInput: { CommandLine: "echo done", IsDaemon: true },
            },
          });
          yield* sayAntigravity(requestedSessionId, "Started the command.");
        } else {
          // agy accepts session/prompt while a promptless reply is still streaming.
          // That reply ends first, followed by the new prompt's own reply and response.
          yield* Deferred.await(wakeReplyEnded);
          yield* sayAntigravity(requestedSessionId, "STEERED");
          yield* antigravityUsage(requestedSessionId);
          yield* Deferred.await(steerResponseReleased);
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }
      const idleError = process.env.T3_ACP_IDLE_ERROR;
      if (idleError === "grok-background" && promptCount === 1) {
        // The structured completion lands before the prompt settles, so it is buffered.
        const taskId = "call-idle-error-background";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: taskId,
            title: "run_terminal_command",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "sleep 1; echo done" },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: taskId,
            status: "completed",
            rawOutput: {
              type: "BackgroundTaskStarted",
              task_id: taskId,
              task_type: "bash",
              status: "running",
              command: "sleep 1; echo done",
            },
          },
        });
        writeJsonRpcNotification("_x.ai/task_completed", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "task_completed",
            task_snapshot: { task_id: taskId, kind: "bash", exit_code: 0, output: "done\n" },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "error" },
        });
        return {};
      }
      if (idleError !== undefined && promptCount === 1) {
        const toolCallId = "tool-call-idle-error-1";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: ["long-running-tool"] },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-idle-error-monitor",
            title: "Monitor",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: ["background-monitor"] },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-idle-error-subagent",
            title: "Subagent",
            kind: "other",
            status: "in_progress",
            rawInput: {},
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: "mock-child-session-idle-error",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-idle-error-child",
            title: "Child tool",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: ["child-tool"] },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "error",
            ...(idleError === "details"
              ? { error: { code: -32000, message: "Missing Authentication header" } }
              : {}),
          },
        });
        return {};
      }
      if (
        process.env.T3_ACP_CRASH_PROMPT === "1" &&
        // Also when the request carries instruction blocks before it.
        request.prompt.some(
          (part) => part.type === "text" && String(part.text).includes("crash now"),
        )
      ) {
        return yield* Effect.sync(() => process.exit(23));
      }

      if (clientFsProbePath !== undefined && clientFsProbeLogPath !== undefined) {
        const probes = [
          [
            "fs/write_text_file",
            { sessionId: requestedSessionId, path: clientFsProbePath, content: "probe" },
          ],
          ["fs/read_text_file", { sessionId: requestedSessionId, path: clientFsProbePath }],
        ] as const;
        for (const [method, params] of probes) {
          const outcome = yield* agent.raw.request(method, params).pipe(
            Effect.map((result) => ({ method, result })),
            Effect.catch((error) =>
              Effect.succeed({
                method,
                errorCode: error._tag === "AcpRequestError" ? error.code : error._tag,
              }),
            ),
          );
          NodeFS.appendFileSync(clientFsProbeLogPath, `${encodeJson(outcome)}\n`, "utf8");
        }
      }

      if (xaiSessionUpdates !== undefined) {
        const updates = decodeXaiSessionUpdates(xaiSessionUpdates);
        for (const update of updates) {
          if (update.sessionUpdate === undefined) {
            yield* Effect.sync(() => writeJsonRpcNotification("_x.ai/mcp/server_status", update));
            continue;
          }
          yield* Effect.sync(() =>
            writeJsonRpcNotification(
              update.sessionUpdate === "agent_message_chunk"
                ? "session/update"
                : "_x.ai/session_notification",
              { sessionId: requestedSessionId, update },
            ),
          );
        }
        return yield* finishPrompt(
          requestedSessionId,
          process.env.T3_ACP_XAI_STOP_REASON === "cancelled" ? "cancelled" : "end_turn",
        );
      }

      if (vibeRetryOutcome !== undefined) {
        if (vibeRetryOutcome === "recovered") {
          yield* Effect.sync(() =>
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tool-before-retry",
                title: "Read file",
                kind: "read",
                status: "in_progress",
              },
            }),
          );
        }
        for (const [index, noticeSessionId] of [
          "unrelated-session",
          requestedSessionId,
          requestedSessionId,
        ].entries()) {
          // Progress from an earlier tool must not end the retry.
          if (index === 2 && vibeRetryOutcome === "recovered") {
            yield* Effect.sync(() =>
              writeJsonRpcNotification("session/update", {
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tool-before-retry",
                  status: "in_progress",
                  rawOutput: { progress: "still reading" },
                },
              }),
            );
          }
          yield* Effect.sync(() =>
            writeJsonRpcNotification("_session/retrying", {
              sessionId: noticeSessionId,
              category: "rate_limited",
              detail: "Rate limit reached. Retrying. api_key=private-key",
            }),
          );
        }
        if (vibeRetryOutcome === "failed") {
          return yield* new AcpError.AcpRequestError({
            code: -31001,
            errorMessage: "Rate limit exceeded for mistral (model: mistral-vibe-cli-latest).",
          });
        }
        if (vibeRetryOutcome === "completed") {
          return yield* finishPrompt(requestedSessionId, "end_turn");
        }
        if (vibeRetryOutcome === "cancelled") {
          return yield* finishPrompt(requestedSessionId, "cancelled");
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Recovered answer" },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (terminalOutputBytes > 0) {
        const terminalId = "long-output";
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: { sessionUpdate: "terminal_update", terminalId, command: "print long output" },
        });
        // 4 KiB chunks of 64-char numbered lines, like a long build log.
        for (let line = 0; line * 64 < terminalOutputBytes; line += 64) {
          let chunk = "";
          for (let i = line + 1; i <= line + 64; i++) {
            chunk += `${String(i).padStart(8, "0")} ${"x".repeat(54)}\n`;
          }
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "terminal_output_chunk",
              terminalId,
              data: Buffer.from(chunk)
                .subarray(0, terminalOutputBytes - line * 64)
                .toString("base64"),
            },
          });
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: { sessionUpdate: "terminal_update", terminalId, exitStatus: { exitCode: 0 } },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitNotice) {
        // A notice in fx 0.0.14's shape for a skipped skill, between two chunks of one message.
        const chunk = (text: string) =>
          writeJsonRpcNotification("session/update", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "mock-notice-message",
              content: { type: "text", text },
            },
          });
        chunk("before the notice, ");
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: "skill discovery warning: candidate was skipped because its metadata is invalid",
          },
        });
        chunk("after the notice");
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitV2Fidelity) {
        yield* agent.client.sessionUpdate({
          sessionId: `${requestedSessionId}-child`,
          update: {
            sessionUpdate: "terminal_update",
            terminalId: "standalone-terminal",
            command: "printf child",
            output: { data: Buffer.from("child").toString("base64") },
          },
        });
        const updates: ReadonlyArray<AcpSchema.SessionUpdate> = [
          {
            sessionUpdate: "user_message_chunk",
            messageId: "user-1",
            content: { type: "text", text: "stale user text" },
          },
          { sessionUpdate: "user_message", messageId: "user-1", content: null },
          {
            sessionUpdate: "agent_thought_chunk",
            messageId: "thought-1",
            content: { type: "text", text: "stale thought" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "assistant-1",
            content: { type: "text", text: "interleaved answer" },
          },
          {
            sessionUpdate: "agent_message",
            messageId: "assistant-1",
            content: [{ type: "text", text: "authoritative answer" }],
          },
          { sessionUpdate: "agent_message", messageId: "assistant-1" },
          {
            sessionUpdate: "agent_thought",
            messageId: "thought-1",
            content: [{ type: "text", text: "final thought" }],
          },
          {
            sessionUpdate: "plan_update",
            plan: { type: "markdown", planId: "plan-a", content: "# Plan A" },
          },
          {
            sessionUpdate: "plan_update",
            plan: {
              type: "items",
              planId: "plan-b",
              entries: [{ content: "Ship B", priority: "high", status: "in_progress" }],
            },
          },
          {
            sessionUpdate: "plan_update",
            plan: {
              type: "items",
              planId: "plan-c",
              entries: [
                { content: "Skipped", priority: "high", status: "cancelled" },
                { content: "Done", priority: "high", status: "completed" },
              ],
            },
          },
          {
            sessionUpdate: "plan_update",
            plan: {
              type: "items",
              planId: "plan-d",
              entries: [{ content: "Skipped", priority: "high", status: "cancelled" }],
            },
          },
          { sessionUpdate: "plan_removed", planId: "plan-a" },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "cancelled-command",
            title: "Cancelled command",
            kind: "execute",
            status: "cancelled",
            rawInput: { command: "cancelled-command" },
          },
          {
            sessionUpdate: "terminal_update",
            terminalId: "standalone-terminal",
            command: "printf proof",
            cwd: process.cwd(),
          },
          {
            sessionUpdate: "terminal_output_chunk",
            terminalId: "standalone-terminal",
            data: Buffer.from("proof").toString("base64"),
          },
          {
            sessionUpdate: "terminal_update",
            terminalId: "standalone-terminal",
            exitStatus: { exitCode: 0 },
          },
          { sessionUpdate: "state_update", state: "requires_action" },
          { sessionUpdate: "state_update", state: "running" },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-diff",
            title: "Edit files",
            kind: "edit",
            status: "completed",
            content: [
              {
                type: "diff",
                changes: [
                  {
                    operation: "move",
                    oldPath: "/workspace/old.ts",
                    path: "/workspace/new.ts",
                    fileType: "text",
                    mimeType: "text/typescript",
                  },
                ],
                patch: {
                  format: "git_patch",
                  text: "diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n",
                },
              },
            ],
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-read",
            title: "Read `src/env.ts`",
            kind: "read",
            status: "completed",
            rawInput: { path: "src/env.ts" },
            locations: [{ path: "src/env.ts" }],
          },
          // Antigravity reports an image read with only a text result, never the image bytes.
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-image-read",
            title: "Read `mockup.png`",
            kind: "read",
            status: "completed",
            rawInput: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
            rawOutput: "View mockup.png",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-search",
            title: "Grep",
            kind: "search",
            status: "completed",
            rawInput: { query: "TODO", path: "apps/web" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-search-explicit-location",
            title: "Grep",
            kind: "search",
            status: "completed",
            rawInput: { query: "  README.md  " },
            locations: [{ path: "README.md" }],
            rawOutput: "# Title",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-search-query-only",
            title: "Grep",
            kind: "search",
            status: "completed",
            rawInput: { query: "TODO" },
            rawOutput: "src/a.ts: TODO",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "structured-search-query-no-output",
            title: "Grep",
            kind: "search",
            status: "completed",
            rawInput: { query: "FIXME" },
          },
          // Grok backend searches: the query only arrives in the completed rawOutput.
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "grok-x-search",
            title: "X search:",
            kind: "search",
            status: "in_progress",
            rawInput: { variant: "XSearch", backend: true },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "grok-x-search",
            title: "X search:",
            status: "completed",
            rawOutput: {
              call_id: "xs_call-1",
              input: '{"query":"conversation_id:42","limit":"10","mode":"Latest"}',
              name: "x_keyword_search",
              id: "grok-x-search",
            },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "grok-web-search",
            title: "Web search:",
            kind: "search",
            status: "completed",
            rawInput: { variant: "WebSearch", backend: true },
            rawOutput: {
              action: {
                type: "search",
                query: "t3 code",
                sources: [
                  { type: "url", url: "https://t3.codes" },
                  { type: "url", url: "https://t3.codes" },
                  { type: "url", url: "https://github.com/pingdotgg/t3code" },
                ],
              },
              id: "grok-web-search",
              status: "completed",
            },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "grok-web-fetch",
            title: "Fetch: https://t3.codes",
            kind: "fetch",
            status: "completed",
            rawInput: { variant: "WebFetch", url: "https://t3.codes" },
            rawOutput: {
              type: "WebFetch",
              Content: { url: "https://t3.codes", content: "SSHCode page" },
            },
            content: [{ type: "content", content: { type: "text", text: "SSHCode page" } }],
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-shell",
            title: "run_command",
            kind: "execute",
            status: "completed",
            rawInput: { command: "cat probe.txt" },
            rawOutput: { commandLine: "cat probe.txt", exitCode: 0, combinedOutput: "after\n" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-web-search",
            title: "Web search",
            kind: "search",
            status: "completed",
            rawInput: { query: "  top story on Hacker News today  " },
            rawOutput:
              "Sources:\n<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz>.",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-run-search-web",
            title: "Running search_web",
            kind: "search",
            status: "completed",
            rawInput: { query: "top story on Hacker News today" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-named-web-search",
            name: "search_web",
            title: '"weather" on Web',
            kind: "search",
            status: "completed",
            rawInput: { query: "weather" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-web-search-streamed",
            title: "Web search",
            kind: "search",
            status: "in_progress",
            rawInput: { query: "streamed citations" },
            rawOutput: "Sources: https://example.com/streamed_(detail)",
          },
          {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "antigravity-web-search-streamed",
            content: { type: "content", content: { type: "text", text: " (updated)" } },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "antigravity-web-search-streamed",
            status: "completed",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "web-search-empty",
            title: "Web search",
            kind: "search",
            status: "completed",
            rawInput: { query: "boats" },
            rawOutput: "No results matched the query.",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "web-search-failure",
            title: "Running search_web",
            kind: "search",
            status: "failed",
            rawInput: { query: "catalog" },
            rawOutput: "The search timed out.",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "web-fetch-failure",
            title: "Fetch",
            kind: "fetch",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "Page unavailable." } }],
          },
          {
            sessionUpdate: "compaction_update",
            compactionId: "compact-1",
            status: "in_progress",
          },
          {
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "compact-1",
            content: { type: "text", text: "Retained decisions." },
          },
          {
            sessionUpdate: "compaction_update",
            compactionId: "compact-1",
            status: "completed",
            summary: [{ type: "text", text: "Retained decisions." }],
          },
        ];
        for (const update of updates) {
          yield* agent.client.sessionUpdate({ sessionId: requestedSessionId, update });
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (residualCallbackTriggerPath !== undefined) {
        yield* Effect.gen(function* () {
          while (!(yield* Effect.sync(() => NodeFS.existsSync(residualCallbackTriggerPath)))) {
            yield* Effect.sleep("20 millis");
          }
          yield* Effect.sync(() => {
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "mock-agent-message",
                content: { type: "text", text: "residual assistant callback" },
              },
            });
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "residual-tool-call",
                title: "Residual tool callback",
                kind: "other",
                status: "pending",
                rawInput: {},
              },
            });
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "plan_update",
                plan: {
                  type: "items",
                  planId: "mock-plan",
                  entries: [
                    { content: "Residual plan callback", priority: "high", status: "pending" },
                  ],
                },
              },
            });
          });
          yield* agent.client
            .requestPermission({
              sessionId: requestedSessionId,
              title: "Residual permission callback",
              subject: {
                type: "tool_call",
                toolCall: {
                  toolCallId: "residual-permission",
                  title: "Residual permission callback",
                },
              },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            })
            .pipe(
              Effect.exit,
              Effect.tap(() => Effect.sync(() => logResidualCallbackResponse("permission"))),
              Effect.ignore,
              Effect.forkDetach,
            );
          yield* agent.client
            .elicit({
              sessionId: requestedSessionId,
              message: "Residual elicitation callback",
              mode: "form",
              requestedSchema: {
                type: "object",
                properties: {
                  approved: { type: "boolean", title: "Approved" },
                },
              },
            })
            .pipe(
              Effect.exit,
              Effect.tap(() => Effect.sync(() => logResidualCallbackResponse("elicitation"))),
              Effect.ignore,
              Effect.forkDetach,
            );
          if (exitAfterResidualCallbacks) {
            yield* Effect.sleep("100 millis");
            return yield* Effect.sync(() => process.exit(0));
          }
        }).pipe(Effect.forkDetach);
      }
      if (completeFirstPromptOnCancel && promptCount === 1) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "native-cancel-tool",
            title: "Long command",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.await(nativeCancelRequested);
        yield* Deferred.await(nativeCancelRelease);
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "native-cancel-tool",
            status: "failed",
            content: [{ type: "content", content: { type: "text", text: "Cancelled." } }],
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Request cancelled." },
          },
        });
        return yield* finishPrompt(requestedSessionId, "cancelled", { nativeCancel: true });
      }

      if (Number.isFinite(promptDelayMs) && promptDelayMs > 0) {
        yield* Effect.sleep(`${promptDelayMs} millis`);
      }

      // "a|b" reports a, then b, in the same prompt (a drop within one step).
      for (const usedTokens of (usageUsedTokensByPrompt[promptCount - 1] ?? "").split("|")) {
        if (usedTokens.trim() === "") continue;
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: { sessionUpdate: "usage_update", used: Number(usedTokens), size: 1_048_576 },
        });
      }

      if (refusePromptOrdinals.has(promptCount)) {
        return yield* finishPrompt(requestedSessionId, "refusal");
      }
      if (cancelPromptOrdinals.has(promptCount)) {
        yield* sayAntigravity(requestedSessionId, "Stopping here.");
        return yield* finishPrompt(requestedSessionId, "cancelled");
      }

      if (compactionPromptOrdinals.has(promptCount)) {
        for (const status of ["in_progress", "completed"] as const) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: `compact-${promptCount}`,
              status,
            },
          });
        }
      }

      if (hermesFailedReply !== undefined) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: hermesFailedReply },
          },
        });
        return yield* AcpError.AcpRequestError.internalError("Internal error", {
          details: "admitted_turn_failed",
        });
      }

      if (failPrompt || promptCount === failPromptOrdinal) {
        return yield* AcpError.AcpRequestError.internalError("Mock prompt failure");
      }

      // QA two-computer test directives: check qa:mcp FIRST so nested directives inside
      // delegate_task arguments (like qa:hold, qa:edit, qa:ask) never trigger on the lead.
      if (qaFixture && promptMentions(request.prompt, "qa:mcp")) {
        if (qaMcpServerId === undefined)
          return yield* AcpError.AcpRequestError.internalError("QA MCP server unavailable");
        const rawCall = promptArgument(request.prompt, "qa:mcp");
        const parsed = yield* decodeQaMcpCall(rawCall).pipe(
          Effect.mapError((error) => AcpError.AcpRequestError.invalidParams(String(error))),
        );
        const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
        yield* agent.client.messageMcp({
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "qa-mcp-call", version: "1" },
          },
        });
        yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
        const outcome = yield* agent.client
          .messageMcp({
            connectionId,
            method: "tools/call",
            params: { name: parsed.name, arguments: parsed.arguments },
          })
          .pipe(
            Effect.match({
              onSuccess: (toolResult) => ({ ok: true as const, result: toolResult }),
              onFailure: (error) => ({
                ok: false as const,
                error: error instanceof Error ? error.message : String(error),
              }),
            }),
          );
        yield* agent.client.disconnectMcp({ connectionId }).pipe(Effect.ignore);
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `QA_MCP_RESULT: ${encodeJson(outcome)}`,
            },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: "qa:team:18" starts 18 subagents with real-looking briefs that work for half an hour;
      // in every dozen one asks the owner, one fails and three report back within a minute or so.
      const qaTeam = qaFixture ? qaTeamRequest(promptText(request.prompt)) : null;
      if (qaTeam !== null) {
        if (qaMcpServerId === undefined)
          return yield* AcpError.AcpRequestError.internalError("QA MCP server unavailable");
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `qa-team-${promptCount}-plan`,
            content: {
              type: "text",
              text: `Splitting this into ${qaTeam.count} areas, one subagent each.`,
            },
          },
        });
        const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
        yield* agent.client.messageMcp({
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "qa-team", version: "1" },
          },
        });
        yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
        const tasks = qaTeamTasks({ ...qaTeam, models: QA_MODELS.map((model) => model.value) });
        for (const [index, { title, role, task, model }] of tasks.entries()) {
          const toolCallId = `qa-team-${promptCount}-${index}`;
          const callArguments = {
            title,
            role,
            task,
            clientRequestId: `qa-team-${promptCount}-${index}`,
            ...(model === undefined
              ? {}
              : {
                  target: { providerInstanceId: "acpRegistry_qa", model },
                  // Without one, a model Auto would not pick is turned down.
                  modelReason: "The fixture shows every model.",
                }),
          };
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: "delegate_task",
              kind: "other",
              status: "in_progress",
              rawInput: { server: "t3-code", tool: "delegate_task", arguments: callArguments },
              _meta: { is_mcp_tool_call: true },
            },
          });
          const outcome = yield* agent.client
            .messageMcp({
              connectionId,
              method: "tools/call",
              params: { name: "delegate_task", arguments: callArguments },
            })
            .pipe(Effect.result);
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: outcome._tag === "Success" ? "completed" : "failed",
            },
          });
        }
        yield* agent.client.disconnectMcp({ connectionId }).pipe(Effect.ignore);
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `qa-team-${promptCount}-started`,
            content: {
              type: "text",
              text: `All ${qaTeam.count} are working. I'll check each report as it comes in and merge what holds up.`,
            },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: a team member's part, from the "qa:job" line in its brief: a step every few seconds,
      // then a question, an error or a report.
      const qaJob = qaFixture ? qaJobRequest(promptText(request.prompt)) : null;
      if (qaJob !== null) {
        const say = (id: string, text: string) =>
          agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `qa-job-${promptCount}-${id}`,
              content: { type: "text", text },
            },
          });
        const startedAt = yield* Clock.currentTimeMillis;
        for (
          let index = 0;
          (yield* Clock.currentTimeMillis) - startedAt < qaJob.seconds * 1000;
          index += 1
        ) {
          if (index % 4 === 0) yield* say(`say-${index}`, qaJob.saying(index / 4));
          const step = qaJob.step(index);
          const toolCallId = `qa-job-${promptCount}-${index}`;
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: step.title,
              kind: step.kind,
              status: "in_progress",
              rawInput: step.input,
            },
          });
          // Uneven on purpose, so a big team never updates in one beat.
          const wait = 3000 + ((process.pid * 7 + index * 1733) % 6000);
          if (yield* qaDelays.cancelledDuring(requestedSessionId, `${wait} millis`))
            return yield* finishPrompt(requestedSessionId, "cancelled");
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
          });
        }
        if (qaJob.outcome === "fail")
          return yield* AcpError.AcpRequestError.internalError(qaJob.error);
        if (qaJob.outcome === "ask" && qaMcpServerId !== undefined) {
          const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
          yield* agent.client.messageMcp({
            connectionId,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "qa-job", version: "1" },
            },
          });
          yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
          yield* agent.client.messageMcp({
            connectionId,
            method: "tools/call",
            params: {
              // The lead answers a subagent's plain question; a key is the owner's to give.
              name: "request_secret",
              arguments: {
                label: "Preview test token",
                reason: "One of the four tests signs in to the preview tab.",
                clientRequestId: `qa-job-ask-${promptCount}`,
              },
            },
          });
          yield* agent.client.disconnectMcp({ connectionId }).pipe(Effect.ignore);
          // Long enough to see a team where one member waits on the owner.
          yield* Effect.sleep("4 minutes");
        }
        yield* say("report", qaJob.report);
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (qaFixture && promptMentions(request.prompt, "qa:hold")) {
        const gatePath = promptArgument(request.prompt, "qa:hold").split(/\s+/u, 1)[0] ?? "";
        if (gatePath.length > 0) {
          if (qaSteering) {
            heldQaSessions.add(requestedSessionId);
            NodeFS.appendFileSync(qaSteering + ".holds", gatePath + "\n", { mode: 0o600 });
          }
          const deadline = (yield* Clock.currentTimeMillis) + 300_000;
          while ((yield* Clock.currentTimeMillis) < deadline) {
            if (cancelledSessions.has(requestedSessionId)) {
              cancelledSessions.delete(requestedSessionId);
              heldQaSessions.delete(requestedSessionId);
              return yield* finishPrompt(requestedSessionId, "cancelled");
            }
            if (NodeFS.existsSync(gatePath)) break;
            yield* Effect.sleep("100 millis");
          }
          heldQaSessions.delete(requestedSessionId);
        }
      }

      if (qaFixture && promptMentions(request.prompt, "qa:edit")) {
        const rawEdit = promptArgument(request.prompt, "qa:edit");
        const parsed = yield* decodeQaEdit(rawEdit).pipe(
          Effect.mapError((error) => AcpError.AcpRequestError.invalidParams(String(error))),
        );
        const rootDir = NodePath.resolve(sessionCwd);
        const targetPath = NodePath.resolve(rootDir, parsed.path);
        const relative = NodePath.relative(rootDir, targetPath);
        if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
          return yield* AcpError.AcpRequestError.invalidParams(
            "qa:edit path must stay inside session cwd",
          );
        }
        NodeFS.mkdirSync(NodePath.dirname(targetPath), { recursive: true });
        NodeFS.writeFileSync(targetPath, parsed.content, "utf8");
        let committed = false;
        if (parsed.commit !== false) {
          NodeChildProcess.execFileSync("git", ["add", "--", relative], { cwd: rootDir });
          NodeChildProcess.execFileSync(
            "git",
            [
              "-c",
              "user.name=QA Fixture",
              "-c",
              "user.email=qa@invalid",
              "commit",
              "-m",
              `QA edit ${relative}`,
            ],
            { cwd: rootDir },
          );
          committed = true;
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `QA_EDIT_DONE: ${encodeJson({ path: relative, cwd: rootDir, committed })}`,
            },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: "qa:secret", "qa:ask" and "qa:delegate" call the app's own tools the way a real
      // agent does, so a UI check can see a secret card, a question card and a subagent.
      // "qa:secret-parts" asks for a credential in parts on one card.
      // "qa:delegate:Sol" names the subagent, "qa:delegate:Sol,Neon,Opus" starts one per name,
      // and a trailing ":wait" keeps them running 2 min.
      const qaDelegate = qaDelegateOptions(request.prompt);
      const qaTool = promptMentions(request.prompt, "qa:secret-parts")
        ? {
            name: "request_secret",
            arguments: {
              label: "Modal token",
              reason: "Runs the GPU job on Modal. Create a token in Modal's settings.",
              fields: [
                { label: "Token ID", placeholder: "ak-…" },
                { label: "Token secret", placeholder: "as-…" },
              ],
              clientRequestId: `qa-secret-parts-${promptCount}`,
            },
            said: "Asked for a secret in parts and kept going.",
          }
        : promptMentions(request.prompt, "qa:secret")
          ? {
              name: "request_secret",
              arguments: {
                label: "QA deploy token",
                reason: "The QA fixture asks for a secret to show its card.",
                clientRequestId: `qa-secret-${promptCount}`,
              },
              said: "Asked for a secret and kept going.",
            }
          : promptMentions(request.prompt, "qa:ask")
            ? {
                name: "ask_user",
                arguments: {
                  questions: [
                    {
                      header: "Fixture",
                      question: "Which fixture answer should the QA agent take?",
                      options: [
                        { label: "First (Recommended)", description: "The recommended answer." },
                        { label: "Second", description: "The other answer." },
                      ],
                      important: true,
                    },
                  ],
                  clientRequestId: `qa-ask-${promptCount}`,
                },
                said: "Asked a question and kept going.",
              }
            : promptMentions(request.prompt, "qa:watch")
              ? {
                  // Bots: "qa:watch <chat id> [<chat id>…]" in a bot's chat.
                  name: "watch_chats",
                  arguments: {
                    threadIds: promptArgument(request.prompt, "qa:watch")
                      .split(/\s+/u)
                      .filter(Boolean),
                  },
                  said: "I'll keep an eye on that chat and tell you when it finishes.",
                  quiet: true,
                }
              : promptMentions(request.prompt, "qa:message-bot")
                ? {
                    // Bots: another chat tells the bot something.
                    name: "message_bot",
                    arguments: {
                      text:
                        promptArgument(request.prompt, "qa:message-bot") ||
                        "The phone build finished. All 12 checks passed.",
                    },
                    said: "Told the bot.",
                    quiet: true,
                  }
                : promptMentions(request.prompt, "qa:remember")
                  ? {
                      name: "bot_memory",
                      arguments: {
                        add:
                          promptArgument(request.prompt, "qa:remember") || "Prefers short updates.",
                      },
                      said: "Got it, I'll remember that.",
                      quiet: true,
                    }
                  : promptMentions(request.prompt, "qa:delegate")
                    ? {
                        name: "delegate_task",
                        arguments: {
                          task: qaDelegate.wait
                            ? "Complete the delegated fixture. qa:wait"
                            : "Complete the delegated fixture.",
                          title: qaDelegate.titles[0]!,
                          clientRequestId: `qa-delegate-${promptCount}`,
                        },
                        said: "Delegated a subagent.",
                      }
                    : promptMentions(request.prompt, "qa:card-inputs")
                      ? {
                          name: "show_card",
                          arguments: {
                            title: "Tune rollout settings",
                            subtitle: "Adjust parameters before deploying to production",
                            tone: "warn",
                            icon: "spark",
                            blocks: [
                              {
                                text: "Pick a target environment, rollout percentage, and release note. Submitting sends one compact reply.",
                              },
                            ],
                            inputs: [
                              {
                                id: "env",
                                kind: "choice",
                                label: "Environment",
                                options: ["Staging", "Canary", "Prod"],
                                default: "Canary",
                              },
                              {
                                id: "region",
                                kind: "choice",
                                label: "Region",
                                options: ["US East", "US West", "EU Central", "AP Tokyo"],
                                default: "US East",
                              },
                              {
                                id: "rollout",
                                kind: "slider",
                                label: "Traffic share",
                                min: 0,
                                max: 100,
                                step: 10,
                                unit: "%",
                                default: 30,
                              },
                              {
                                id: "notify",
                                kind: "toggle",
                                label: "Post release alert",
                                default: true,
                              },
                              {
                                id: "note",
                                kind: "text",
                                label: "Release note",
                                default: "Native cards rollout",
                              },
                            ],
                            submit: "Apply settings",
                          },
                          said: "Tune the controls above and submit when ready.",
                        }
                      : promptMentions(request.prompt, "qa:card-stream")
                        ? {
                            name: "show_card",
                            streamDelayMs: 6_000,
                            arguments: {
                              title: "Overnight pipeline check",
                              subtitle: "Finished gathering test results",
                              tone: "good",
                              icon: "clock",
                              blocks: [
                                {
                                  stats: [
                                    { label: "Suites", value: "18", delta: "+2" },
                                    { label: "Pass rate", value: "99.4%", delta: "+0.6%" },
                                  ],
                                },
                                {
                                  progress: {
                                    percent: 100,
                                    label: "Verification complete",
                                    eta: "Done",
                                  },
                                },
                              ],
                            },
                            said: "Pipeline summary is ready.",
                          }
                        : promptMentions(request.prompt, "qa:card")
                          ? {
                              name: "show_card",
                              arguments: {
                                title: "Morning build overview",
                                subtitle: "4 workflows checked across web, server, and iOS",
                                tone: "good",
                                icon: "bot",
                                blocks: [
                                  {
                                    text: "All core checks passed. **Server latency** dropped after yesterday's cache change.",
                                  },
                                  {
                                    stats: [
                                      { label: "Passed", value: "418", delta: "+14" },
                                      { label: "Failed", value: "1", delta: "−3", tone: "good" },
                                      {
                                        label: "P95 latency",
                                        value: "84ms",
                                        delta: "−18ms",
                                        tone: "good",
                                      },
                                      { label: "Coverage", value: "91.2%", delta: "+0.8%" },
                                    ],
                                  },
                                  {
                                    progress: {
                                      percent: 76,
                                      label: "Uploading release artifacts",
                                      eta: "14s left",
                                    },
                                  },
                                  {
                                    rows: [
                                      {
                                        title: "Server integration",
                                        detail: "28 tests · 0 regressions",
                                        status: "done",
                                        value: "1m 12s",
                                      },
                                      {
                                        title: "iOS simulator build",
                                        detail: "Compiling React Native bundle",
                                        status: "running",
                                        value: "76%",
                                      },
                                      {
                                        title: "Migration check",
                                        detail: "Awaiting reviewer sign-off",
                                        status: "waiting",
                                        value: "2m",
                                      },
                                      {
                                        title: "Nightly fuzz job",
                                        detail: "1 timeout in worker pool",
                                        status: "failed",
                                        value: "4m 05s",
                                      },
                                      {
                                        title: "Artifact prune",
                                        status: "idle",
                                        value: "Queued",
                                      },
                                    ],
                                  },
                                  {
                                    chart: {
                                      kind: "bar",
                                      series: [
                                        { label: "Builds", points: [14, 19, 17, 24, 28, 22, 31] },
                                        { label: "Deploys", points: [6, 9, 8, 12, 15, 11, 16] },
                                      ],
                                      xLabels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
                                    },
                                  },
                                  {
                                    chart: {
                                      kind: "line",
                                      series: [
                                        {
                                          label: "Median ms",
                                          points: [128, 120, 112, 105, 96, 89, 84],
                                        },
                                        {
                                          label: "P95 ms",
                                          points: [240, 228, 215, 204, 192, 185, 176],
                                        },
                                      ],
                                      xLabels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
                                    },
                                  },
                                ],
                                actions: [
                                  {
                                    label: "Ship release",
                                    reply: "Go ahead and ship this release to staging.",
                                    style: "primary",
                                  },
                                  {
                                    label: "Re-run fuzz",
                                    reply: "Re-run the nightly fuzz job once.",
                                    style: "plain",
                                  },
                                  {
                                    label: "Abort",
                                    reply: "Abort the release and pause deploys.",
                                    style: "danger",
                                  },
                                ],
                              },
                              said: "Let me know how you'd like to proceed.",
                            }
                          : undefined;
      if (qaFixture && qaTool !== undefined) {
        if (qaMcpServerId === undefined)
          return yield* AcpError.AcpRequestError.internalError("QA MCP server unavailable");
        const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
        yield* agent.client.messageMcp({
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "qa-tool-call", version: "1" },
          },
        });
        yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
        // Report the delegation as a tool call without output, the way Codex records it, so a
        // UI check can see the row fold into the subagent card.
        const calls: ReadonlyArray<Schema.JsonObject> =
          qaTool.name === "delegate_task"
            ? qaDelegate.titles.map((title, index) => ({
                ...qaTool.arguments,
                title,
                clientRequestId: `qa-delegate-${promptCount}-${index}`,
              }))
            : [qaTool.arguments];
        let result: unknown = undefined;
        for (const [index, callArguments] of calls.entries()) {
          const toolCallId = `qa-tool-${promptCount}-${index}`;
          if (qaTool.name === "delegate_task" || qaTool.name === "show_card") {
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                title: qaTool.name,
                kind: "other",
                status: "in_progress",
                rawInput: { server: "t3-code", tool: qaTool.name, arguments: callArguments },
                _meta: { is_mcp_tool_call: true },
              },
            });
          }
          const toolResult = yield* agent.client.messageMcp({
            connectionId,
            method: "tools/call",
            params: { name: qaTool.name, arguments: callArguments },
          });
          result = toolResult;
          if (qaTool.name === "delegate_task" || qaTool.name === "show_card") {
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: "completed",
                ...(qaTool.name === "show_card" ? { rawOutput: toolResult } : {}),
              },
            });
          }
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              // Bot fixtures read like a bot's reply; the others show what the tool returned.
              text:
                "quiet" in qaTool && qaTool.quiet
                  ? qaTool.said
                  : `${qaTool.said}\n\n${qaTool.name} returned: ${encodeJson(result).slice(0, 600)}`,
            },
          },
        });
        yield* agent.client.disconnectMcp({ connectionId });
        // "qa:delegate:… qa:progress" keeps going: a lead reporting progress over its team.
        if (qaTool.name !== "delegate_task" || !promptMentions(request.prompt, "qa:progress")) {
          return yield* finishPrompt(requestedSessionId, "end_turn");
        }
      }

      // QA: "qa:progress" reports live progress (Settings > Agents token use High) through four
      // stages over about two and a half minutes, the way the High instruction asks;
      // "qa:progress-team" first delegates a subagent that reports its own. "qa:progress-todo"
      // never reports and only keeps a todo list, for the fallback stages.
      if (qaFixture && promptMentions(request.prompt, "qa:progress")) {
        const stages = [
          { title: "Read the code", minutes: 1 },
          { title: "Build the server tool", minutes: 2 },
          { title: "Draw the Mac and phone cards", minutes: 3 },
          { title: "Take screenshots", minutes: 1 },
        ];
        const updates = [
          "Reading the server and both apps first.",
          "Read the spec; building the server tool now.",
          "Tests pass on the server; now building the phone screen.",
          "Both cards look right; taking screenshots.",
          "All done.",
        ];
        const waits = ["25 seconds", "40 seconds", "50 seconds", "30 seconds"] as const;
        if (promptMentions(request.prompt, "qa:progress-todo")) {
          for (let index = 0; index <= stages.length; index++) {
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "plan",
                entries: stages.map((stage, position) => ({
                  content: stage.title,
                  priority: "medium",
                  status:
                    position < index ? "completed" : position === index ? "in_progress" : "pending",
                })),
              },
            });
            const wait = waits[index];
            if (wait !== undefined && (yield* qaDelays.cancelledDuring(requestedSessionId, wait))) {
              return yield* finishPrompt(requestedSessionId, "cancelled");
            }
          }
          return yield* finishPrompt(requestedSessionId, "end_turn");
        }
        if (qaMcpServerId === undefined)
          return yield* AcpError.AcpRequestError.internalError("QA MCP server unavailable");
        const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
        yield* agent.client.messageMcp({
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "qa-progress", version: "1" },
          },
        });
        yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
        if (promptMentions(request.prompt, "qa:progress-team")) {
          yield* agent.client.messageMcp({
            connectionId,
            method: "tools/call",
            params: {
              name: "delegate_task",
              arguments: {
                task: "qa:progress Build the phone card.",
                title: "Phone card",
                clientRequestId: `qa-progress-team-${promptCount}`,
              },
            },
          });
        }
        for (let index = 0; index <= stages.length; index++) {
          yield* agent.client.messageMcp({
            connectionId,
            method: "tools/call",
            params: {
              name: "report_progress",
              arguments: {
                stages: stages.map((stage, position) => ({
                  title: stage.title,
                  minutes: stage.minutes,
                  status: position < index ? "done" : position === index ? "active" : "pending",
                })),
                ...(updates[index] === undefined ? {} : { update: updates[index] }),
              },
            },
          });
          const wait = waits[index];
          if (wait !== undefined && (yield* qaDelays.cancelledDuring(requestedSessionId, wait))) {
            yield* agent.client.disconnectMcp({ connectionId });
            return yield* finishPrompt(requestedSessionId, "cancelled");
          }
        }
        yield* agent.client.disconnectMcp({ connectionId });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reported progress through every stage." },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA exercises the real scoped MCP call, including the creation receipt and startup result.
      if (qaFixture && promptMentions(request.prompt, "qa:create")) {
        if (qaMcpServerId === undefined)
          return yield* AcpError.AcpRequestError.internalError("QA MCP server unavailable");
        const { connectionId } = yield* agent.client.connectMcp({ serverId: qaMcpServerId });
        yield* agent.client.messageMcp({
          connectionId,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "qa-created-chat", version: "1" },
          },
        });
        yield* agent.client.notifyMcp({ connectionId, method: "notifications/initialized" });
        const state = promptMentions(request.prompt, "failed")
          ? "failed"
          : promptMentions(request.prompt, "working")
            ? "working"
            : "done";
        yield* agent.client.messageMcp({
          connectionId,
          method: "tools/call",
          params: {
            name: "create_threads",
            arguments: {
              threads: [
                {
                  title: `Created chat (${state})`,
                  prompt:
                    state === "failed"
                      ? promptMentions(request.prompt, "late-failed")
                        ? "qa:late-fail"
                        : "qa:delayed-fail"
                      : state === "working"
                        ? "qa:stream"
                        : "Complete the created chat fixture.",
                },
              ],
            },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Created a separate chat." },
          },
        });
        yield* agent.client.disconnectMcp({ connectionId });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (qaFixture && promptMentions(request.prompt, "qa:delayed-fail")) {
        yield* Effect.sleep("12 seconds");
        return yield* AcpError.AcpRequestError.internalError(
          "Budget exhausted. Add credits or raise the spending limit.",
        );
      }
      if (qaFixture && promptMentions(request.prompt, "qa:late-fail")) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Starting the simulation." },
          },
        });
        yield* Effect.sleep("30 seconds");
        return yield* AcpError.AcpRequestError.internalError(
          "Budget exhausted. Add credits or raise the spending limit.",
        );
      }

      // QA: a prompt containing "qa:fail" fails like a provider error, so a UI check can see
      // how a failing provider looks.
      if (qaFixture && promptMentions(request.prompt, "qa:budget")) {
        return yield* AcpError.AcpRequestError.internalError(
          "Budget exhausted. Add credits or raise the spending limit.",
        );
      }
      if (qaFixture && promptMentions(request.prompt, "qa:fail")) {
        return yield* AcpError.AcpRequestError.internalError("QA provider error (requested).");
      }

      // QA: "qa:wait" keeps the turn working for two minutes, so a UI check can see
      // running-chat states (working rows, timers, Stop).
      if (qaFixture && promptMentions(request.prompt, "qa:wait")) {
        if (yield* qaDelays.cancelledDuring(requestedSessionId, "120 seconds")) {
          return yield* finishPrompt(requestedSessionId, "cancelled");
        }
      }

      // QA: "qa:tool" keeps one command running for two minutes, for its row and its time.
      if (qaFixture && promptMentions(request.prompt, "qa:tool")) {
        const toolCallId = `qa-tool-${promptCount}`;
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "pnpm test --filter web",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "pnpm test --filter web" },
          },
        });
        const cancelled = yield* qaDelays.cancelledDuring(requestedSessionId, "120 seconds");
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: cancelled ? "failed" : "completed",
            content: [{ type: "content", content: { type: "text", text: "182 passed" } }],
          },
        });
        if (cancelled) return yield* finishPrompt(requestedSessionId, "cancelled");
      }

      // QA: "qa:images" reads the workspace's sheets/*.jpg one at a time, about a second
      // apart, returning each as tool output the way Gemini reads contact sheets, so a UI
      // check can watch a work group's image strip grow while the turn is still running.
      if (qaFixture && promptMentions(request.prompt, "qa:images")) {
        const directory = `${process.cwd()}/sheets`;
        const sheets = NodeFS.existsSync(directory)
          ? NodeFS.readdirSync(directory)
              .filter((name) => name.endsWith(".jpg"))
              .sort()
          : [];
        for (const [index, name] of sheets.entries()) {
          if (cancelledSessions.has(requestedSessionId))
            return yield* finishPrompt(requestedSessionId, "cancelled");
          const toolCallId = `qa-images-${promptCount}-${index}`;
          const path = `${directory}/${name}`;
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: `Read sheets/${name}`,
              kind: "read",
              status: "pending",
              rawInput: { path },
            },
          });
          yield* Effect.sleep("1200 millis");
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              // Returned as tool output, as Gemini's file reads are.
              content: [
                {
                  type: "content",
                  content: {
                    type: "image",
                    mimeType: "image/jpeg",
                    data: NodeFS.readFileSync(path).toString("base64"),
                  },
                },
              ],
            },
          });
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Looked at ${sheets.length} contact sheets.` },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: "qa:rich" answers like a real coding turn (search, reads, an edit, a test run, then
      // a markdown reply with a list and code), so many of them make a realistic long chat to
      // screenshot and to measure scrolling on.
      if (qaFixture && promptMentions(request.prompt, "qa:rich")) {
        const files = [
          "src/features/threads/ThreadFeed.tsx",
          "src/features/home/HomeScreen.tsx",
          "src/lib/threadFeedProjection.ts",
          "src/components/MarkdownView.tsx",
          "src/features/settings/SettingsSheet.tsx",
        ];
        const file = files[promptCount % files.length]!;
        const symbol = ["rowHeight", "groupTools", "renderItem", "measureText", "sectionGap"][
          promptCount % 5
        ]!;
        const say = (id: string, text: string) =>
          agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `qa-rich-${promptCount}-${id}`,
              content: { type: "text", text },
            },
          });
        const tool = (
          id: string,
          title: string,
          kind: "read" | "search" | "edit" | "execute",
          rawInput: Record<string, string>,
          content: ReadonlyArray<AcpSchema.ToolCallContent>,
        ) =>
          Effect.gen(function* () {
            const toolCallId = `qa-rich-${promptCount}-${id}`;
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                title,
                kind,
                status: "pending",
                rawInput,
              },
            });
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: "completed",
                content,
              },
            });
          });
        const text = (value: string): AcpSchema.ToolCallContent => ({
          type: "content",
          content: { type: "text", text: value },
        });
        yield* say(
          "intro",
          `I'll trace where \`${symbol}\` is computed in \`${file}\` and check what changes on each update.`,
        );
        yield* tool("search", `Search for ${symbol}`, "search", { pattern: symbol }, [
          text(`${file}:42\n${file}:118\nsrc/lib/layout.ts:7`),
        ]);
        yield* tool("read-1", `Read ${file}`, "read", { path: file }, [
          text(
            `export function ${symbol}(input: Input) {\n  return input.size * 2;\n}\n`.repeat(8),
          ),
        ]);
        yield* tool("read-2", "Read src/lib/layout.ts", "read", { path: "src/lib/layout.ts" }, [
          text("export const GAP = 12;\nexport const ROW = 44;\n".repeat(10)),
        ]);
        yield* tool("edit", `Edit ${file}`, "edit", { path: file }, [
          {
            type: "diff",
            path: file,
            oldText: `const value = ${symbol}(input);\nreturn <Row height={value} />;\n`,
            newText: `const value = useMemo(() => ${symbol}(input), [input]);\nreturn <Row height={value} />;\n`,
          },
        ]);
        yield* tool(
          "test",
          `vp test run ${file.replace(".tsx", ".test.tsx").replace(/\.ts$/, ".test.ts")}`,
          "execute",
          { command: `vp test run ${file}` },
          [
            text(
              ` ✓ ${file} (${6 + (promptCount % 9)} tests) 412ms\n\n Test Files  1 passed (1)\n      Tests  ${6 + (promptCount % 9)} passed`,
            ),
          ],
        );
        yield* say(
          "reply",
          [
            `Found it. \`${symbol}\` ran on every render, so each streamed chunk recomputed it for the whole list.`,
            "",
            "### What changed",
            "",
            `- **${file}**: memoized \`${symbol}\` on its input, so unchanged rows skip the work.`,
            "- Kept the row height stable while text streams in, which stops the list from jumping.",
            `- Added a test that renders ${20 + promptCount} rows and checks each one measures once.`,
            "",
            "```tsx",
            `export function Row({ input }: { input: Input }) {`,
            `  const value = useMemo(() => ${symbol}(input), [input]);`,
            "  return (",
            "    <View style={{ height: value }}>",
            "      <Text numberOfLines={2}>{input.title}</Text>",
            "    </View>",
            "  );",
            "}",
            "```",
            "",
            promptCount % 3 === 0
              ? "| Case | Before | After |\n| --- | --- | --- |\n| Cold open | 180 ms | 95 ms |\n| Streaming | 14 ms/chunk | 3 ms/chunk |\n"
              : `The tests pass. Next I'd look at \`${files[(promptCount + 1) % files.length]}\`, which has the same pattern.`,
          ].join("\n"),
        );
        // Context occupancy grows each turn, so the chat details panel has a meter to show.
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "usage_update",
            used: Math.min(40_000 + promptCount * 36_000, 260_000),
            size: 272_000,
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: "qa:long" fills one turn with 300 finished tool calls and text between them, so
      // a profile can measure a long chat's timeline.
      if (qaFixture && promptMentions(request.prompt, "qa:long")) {
        for (let step = 0; step < 300; step += 1) {
          const toolCallId = `qa-long-${promptCount}-${step}`;
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: `Read src/module${step}.ts`,
              kind: "read",
              status: "pending",
              rawInput: { path: `src/module${step}.ts` },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: `export const value${step} = ${step};\n`.repeat(20),
                  },
                },
              ],
            },
          });
          if (step % 10 === 9) {
            yield* agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: `qa-long-text-${promptCount}-${step}`,
                content: {
                  type: "text",
                  text: `Checked modules up to ${step}. Next I look at **module${step + 1}** and \`value${step + 1}\`.`,
                },
              },
            });
          }
          yield* Effect.sleep("2 millis");
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // QA: "qa:stream" streams a long reply in small chunks for about 30 seconds, the way
      // a model writes, so a profile can see what each streamed chunk costs the UI.
      // "qa:stream-fast" writes many paragraphs per chunk, faster than the chat view scrolls.
      // "qa:stream-table" writes a long table a few characters at a time.
      if (qaFixture && promptMentions(request.prompt, "qa:stream-table")) {
        for (let at = 0; at < QA_LONG_TABLE.length; at += 24) {
          if (cancelledSessions.has(requestedSessionId))
            return yield* finishPrompt(requestedSessionId, "cancelled");
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "qa-stream-table-message",
              content: { type: "text", text: QA_LONG_TABLE.slice(at, at + 24) },
            },
          });
          yield* Effect.sleep("50 millis");
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }
      if (qaFixture && promptMentions(request.prompt, "qa:stream")) {
        const paragraphs = promptMentions(request.prompt, "qa:stream-fast") ? 12 : 0;
        for (let chunk = 0; chunk < 600; chunk += 1) {
          // Stop ends the stream at once, as a real model does.
          if (cancelledSessions.has(requestedSessionId))
            return yield* finishPrompt(requestedSessionId, "cancelled");
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "qa-stream-message",
              content: {
                type: "text",
                text:
                  chunk % 40 === 39
                    ? `\n\n## Part ${(chunk + 1) / 40}\n\n`
                    : `word${chunk} with \`code\` and **bold** text, ${"\n\nAnother short paragraph.".repeat(paragraphs)}`,
              },
            },
          });
          yield* Effect.sleep("50 millis");
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitStaleXAiPromptCompleteBeforeSecondHang && promptCount === 1) {
        return yield* finishPrompt(requestedSessionId, "end_turn", {
          promptId: "mock-stale-xai-prompt-1",
          requestId: "mock-stale-xai-prompt-1",
        });
      }

      if (emitStaleXAiPromptCompleteBeforeSecondHang && promptCount === 2) {
        const currentPromptId = promptIdFromRequestMeta(request) ?? "mock-current-xai-prompt-2";
        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: "mock-stale-xai-prompt-1",
          stopReason: "end_turn",
          agentResult: null,
        });

        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: currentPromptId,
          stopReason: "end_turn",
          agentResult: null,
        });

        return yield* Effect.never;
      }

      if (emitOverlappingXAiPromptCompleteOutOfOrder && promptCount === 1) {
        overlappingFirstPromptId = promptIdFromRequestMeta(request);
        return yield* Effect.never;
      }

      if (emitOverlappingXAiPromptCompleteOutOfOrder && promptCount === 2) {
        const secondPromptId = promptIdFromRequestMeta(request);
        if (overlappingFirstPromptId !== undefined && secondPromptId !== undefined) {
          writeJsonRpcNotification("_x.ai/session/prompt_complete", {
            sessionId: requestedSessionId,
            promptId: secondPromptId,
            stopReason: "end_turn",
            agentResult: null,
          });
          writeJsonRpcNotification("_x.ai/session/prompt_complete", {
            sessionId: requestedSessionId,
            promptId: overlappingFirstPromptId,
            stopReason: "end_turn",
            agentResult: null,
          });
        }
        return yield* Effect.never;
      }

      if (emitTrackedToolCallKindThenHang !== undefined) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tracked-tool-call",
            title: "git status",
            kind: emitTrackedToolCallKindThenHang as AcpSchema.ToolKind,
            status: "pending",
            rawInput: { command: "git status" },
          },
        });
        return yield* Effect.never;
      }

      if (
        hangPromptForever ||
        (hangFirstPromptForever && promptCount === 1) ||
        (emitEmptySuccessfulBashThenHang && promptCount === 2)
      ) {
        return yield* Effect.never;
      }

      if (
        emitRunningCommandThenHang ||
        (emitRunningCommandThenHangOnFirstPrompt && promptCount === 1)
      ) {
        const toolCallId = "tool-call-running-1";
        if (runningCommandPidPath !== undefined) {
          const command = runningCommandIgnoresTerm
            ? 'trap "" TERM; bash -c \'trap "" TERM; while :; do sleep 1; done\' & child=$!; printf "%s %s\n" "$$" "$child" > "$1"; wait "$child"'
            : 'sleep 120 & child=$!; printf "%s %s\n" "$$" "$child" > "$1"; wait "$child"';
          if (runningCommandSeparateSession) {
            const launcher = [
              'const { spawn } = require("node:child_process");',
              "const child = spawn(process.argv[1], process.argv.slice(2), { stdio: 'ignore' });",
              "child.once('exit', (code, signal) => process.exitCode = code ?? (signal ? 1 : 0));",
            ].join(" ");
            const detachedCommand = runningCommandIgnoresTerm
              ? 'trap "" TERM; bash -c \'trap "" TERM; while :; do sleep 1; done\' & child=$!; printf "%s %s %s\n" "$PPID" "$$" "$child" > "$1"; wait "$child"'
              : 'sleep 120 & child=$!; printf "%s %s %s\n" "$PPID" "$$" "$child" > "$1"; wait "$child"';
            // Nested bash publishes "$PPID $$ $child" once it starts. Do not
            // write the launcher PID alone here: that races with bash and can
            // clobber the triple that interrupt tests wait for.
            const detachedLauncher = NodeChildProcess.spawn(
              process.execPath,
              ["-e", launcher, "bash", "-c", detachedCommand, "bash", runningCommandPidPath],
              { detached: true, stdio: "ignore" },
            );
            detachedLauncher.unref();
          } else {
            NodeChildProcess.spawn("bash", ["-c", command, "bash", runningCommandPidPath], {
              stdio: "ignore",
            });
          }
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              command: ["sleep", "120"],
            },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "in_progress",
            rawInput: {
              command: ["sleep", "120"],
            },
            // Grok-like mid-stream Bash re-report: exit_code 0 while still running.
            rawOutput: { type: "Bash", exit_code: 0 },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-output-1",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-running-1" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-output-1",
            status: "in_progress",
            rawOutput: { task_id: "task-running-1", status: "running" },
          },
        });
        if (exitAfterRunningCommandLaunch) {
          yield* Effect.sleep("100 millis");
          // On a busy machine the command needs longer to start and name its processes.
          if (runningCommandPidPath !== undefined)
            while (NodeFS.readFileSync(runningCommandPidPath, "utf8").trim() === "")
              yield* Effect.sleep("10 millis");
          return yield* Effect.sync(() => process.exit(0));
        }
        // Stay open until session/cancel so interrupt tests can observe a running tool.
        while (!cancelledSessions.has(requestedSessionId)) {
          yield* Effect.sleep("25 millis");
        }
        cancelledSessions.delete(requestedSessionId);
        return yield* finishPrompt(requestedSessionId, "cancelled");
      }

      if (emitXAiRateLimitThenHang) {
        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: promptIdFromRequestMeta(request) ?? "mock-xai-rate-limit-prompt-1",
          stopReason: "rate_limit",
          agentResult: null,
        });
        return yield* Effect.never;
      }

      if (emitContentThenHang) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial before stall" },
          },
        });
        return yield* Effect.never;
      }

      if (emitPlanThenHang) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "plan",
            entries: [
              {
                content: "Wait for more ACP progress",
                priority: "high",
                status: "in_progress",
              },
            ],
          },
        });
        return yield* Effect.never;
      }

      if (emitActiveToolThenHang) {
        const toolCallId = "tool-call-long-running-1";
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Long-running tool",
            kind: "execute",
            status: "pending",
            rawInput: { command: ["long-running-tool"] },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          },
        });
        return yield* Effect.never;
      }
      if (emitEmptySuccessfulBash || (emitEmptySuccessfulBashThenHang && promptCount === 1)) {
        const update = {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-empty-success-1",
            title: "Terminal",
            kind: "execute",
            status: "completed",
            rawInput: { command: "true" },
            rawOutput: { type: "Bash", exit_code: 0 },
          },
        } as const;
        yield* agent.client.sessionUpdate(update);
        yield* Effect.sleep("25 millis");
        yield* agent.client.sessionUpdate(update);
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitXAiPromptCompleteThenHang) {
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "hello from" },
          },
        });

        if (emitForeignSessionUpdates) {
          writeJsonRpcNotification("session/update", {
            sessionId: "mock-child-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "mock-agent-message",
              content: { type: "text", text: "child before completion" },
            },
          });
        }

        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: promptIdFromRequestMeta(request) ?? "mock-xai-prompt-1",
          ...(omitXAiPromptCompleteStopReason ? {} : { stopReason: "end_turn" }),
          agentResult: null,
        });

        if (emitForeignSessionUpdates) {
          writeJsonRpcNotification("session/update", {
            sessionId: "mock-child-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "child-tool-call-1",
              title: "Child-only tool",
              kind: "other",
              status: "pending",
              rawInput: {},
            },
          });
          writeJsonRpcNotification("session/update", {
            sessionId: "mock-child-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "mock-agent-message",
              content: { type: "text", text: "child after completion" },
            },
          });
        }

        for (const text of [" ", "mo", "ck"]) {
          writeJsonRpcNotification("session/update", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "mock-agent-message",
              content: { type: "text", text },
            },
          });
        }

        return yield* Effect.never;
      }

      if (emitGrokMonitorPostTurnPoll) {
        const monitorCallId = "call-monitor-1";
        const pollCallId = "call-monitor-poll-1";
        const taskId = "01a05f41-5107-7550-821e-79e8d1cd7687";
        const description = "Watch count-sheet Typst unit until done";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: monitorCallId,
            title: "monitor",
            kind: "other",
            status: "pending",
            rawInput: { description },
            _meta: {
              "x.ai/tool": { version: 1, name: "monitor", kind: "task", namespace: "grok_build" },
            },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorCallId,
            status: "completed",
            rawInput: { description },
            rawOutput: {
              type: "Monitor",
              taskId,
              timeoutMs: 36_000_000,
            },
          },
        });
        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: promptIdFromRequestMeta(request) ?? "mock-xai-prompt-1",
          stopReason: "end_turn",
          agentResult: null,
        });
        yield* Effect.sleep("120 millis");
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: pollCallId,
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "completed",
            rawInput: { variant: "TaskOutput", task_ids: [taskId], timeout_ms: 0 },
            rawOutput: {
              type: "TaskOutput",
              Result: {
                task_id: taskId,
                command: `[monitor] ${description}`,
                status: "completed",
                exit_code: 0,
                output: "Monitor finished.",
              },
            },
          },
        });
        return yield* Effect.never;
      }

      if (emitGrokTasksEndingMidTurn) {
        // Grok 1.0.62: commands still running after their 30 s block move to
        // the background with the tool call id as task id, and both end while
        // the prompt is open. The agent polls the first and never the second.
        const background = (toolCallId: string, command: string) => {
          writeJsonRpcNotification("session/update", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: "run_terminal_command",
              kind: "execute",
              status: "in_progress",
              rawInput: { command, description: command },
            },
          });
          writeJsonRpcNotification("_x.ai/task_backgrounded", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "task_backgrounded",
              tool_call_id: toolCallId,
              task_id: toolCallId,
              command,
            },
          });
          writeJsonRpcNotification("session/update", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              rawOutput: {
                type: "BackgroundTaskStarted",
                task_id: toolCallId,
                task_type: "bash",
                status: "running",
                command,
              },
            },
          });
        };
        const complete = (taskId: string, command: string, output?: string) =>
          writeJsonRpcNotification("_x.ai/task_completed", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "task_completed",
              task_snapshot: {
                task_id: taskId,
                command,
                ...(output === undefined ? {} : { output }),
                exit_code: 0,
                signal: null,
                completed: true,
                kind: "bash",
                description: command,
                is_backgrounded: true,
              },
              will_wake: true,
            },
          });
        const polled = "call-e975ffca-83c6-4040-84a3-e7e56870a4b9-37";
        const unpolled = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-41";
        const outputless = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-42";
        // Killed with no task_completed, as older Grok builds report kills.
        const killed = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-43";
        background(polled, "strings-diff model ids");
        background(unpolled, "download builds");
        background(outputless, "unpack builds");
        background(killed, "watch builds");
        // Its own Bash frame completes it before the task_completed.
        const selfCompleted = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-45";
        background(selfCompleted, "index builds");
        // A failed poll call is not the task's end: the next poll says running.
        const failedPoll = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-46";
        background(failedPoll, "mirror builds");
        const poll = (pollCallId: string, status: "completed" | "failed", taskStatus?: string) =>
          writeJsonRpcNotification("session/update", {
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: pollCallId,
              title: "get_command_or_subagent_output",
              kind: "other",
              status,
              rawInput: { variant: "TaskOutput", task_ids: [failedPoll], timeout_ms: 0 },
              ...(taskStatus === undefined
                ? {}
                : {
                    rawOutput: {
                      type: "TaskOutput",
                      Result: { task_id: failedPoll, command: "mirror builds", status: taskStatus },
                    },
                  }),
            },
          });
        poll("call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-47", "failed");
        poll("call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-48", "completed", "running");
        // A monitor whose end arrives as task_completed, then an end reminder
        // (hydration hold), then its own completing Bash frame.
        const monitorCallId = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-49";
        const monitorTaskId = "0d1e2f30-4a5b-4c6d-8e9f-a0b1c2d3e4f5";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorCallId,
            title: "monitor",
            kind: "other",
            status: "completed",
            rawInput: { description: "Watch build log" },
            rawOutput: { type: "Monitor", taskId: monitorTaskId, timeoutMs: 600_000 },
          },
        });
        yield* Effect.sleep("50 millis");
        complete(polled, "strings-diff model ids", "wrote strings\n");
        complete(unpolled, "download builds", "downloaded\n");
        complete(outputless, "unpack builds");
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: selfCompleted,
            status: "completed",
            rawOutput: {
              type: "Bash",
              output_for_prompt: "indexed\n",
              exit_code: 0,
              command: "index builds",
            },
          },
        });
        complete(selfCompleted, "index builds", "indexed\n");
        complete(failedPoll, "mirror builds", "mirrored\n");
        writeJsonRpcNotification("_x.ai/task_completed", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "task_completed",
            task_snapshot: { task_id: monitorTaskId, kind: "monitor", exit_code: 0 },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: `<system-reminder>Monitor "${monitorTaskId}" ended (exited (code 0)).</system-reminder>`,
            },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorCallId,
            status: "completed",
            rawOutput: { type: "Bash", output_for_prompt: "build ok\n", exit_code: 0 },
          },
        });
        yield* Effect.sleep("50 millis");
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-40",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "completed",
            rawInput: { variant: "TaskOutput", task_ids: [polled], timeout_ms: 0 },
            rawOutput: {
              type: "TaskOutput",
              Result: {
                task_id: polled,
                command: "strings-diff model ids",
                status: "completed",
                exit_code: 0,
                output: "wrote strings\n",
              },
            },
          },
        });
        const killCallId = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-44";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: killCallId,
            title: "kill_command_or_subagent",
            kind: "other",
            status: "in_progress",
            rawInput: { variant: "KillTask", task_id: killed },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: killCallId,
            title: "kill call-634 (killed)",
            status: "completed",
            rawOutput: {
              type: "KillTask",
              Result: { task_id: killed, outcome: "killed", message: "Task was terminated" },
            },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Findings written." },
          },
        });
        yield* Effect.sleep("50 millis");
        // After the prompt settles Grok re-reports a finished command as an
        // empty Bash frame, which alone would read as still running.
        yield* Effect.sleep(omitGrokLateReReports ? "1 hour" : "300 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              for (const toolCallId of [outputless, selfCompleted]) {
                writeJsonRpcNotification("session/update", {
                  sessionId: requestedSessionId,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    rawOutput: { type: "Bash", output: [], exit_code: 0, command: "re-report" },
                  },
                });
              }
            }),
          ),
          Effect.forkDetach,
        );
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitGrokBackgroundTaskStarted) {
        const toolCallId = "call-fb9d0000-0000-0000-0000-000000000026";
        const command = "sleep 40; echo done-a";
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "run_terminal_command",
            kind: "execute",
            status: "in_progress",
            rawInput: { command },
          },
        });
        writeJsonRpcNotification("session/update", {
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: {
              type: "BackgroundTaskStarted",
              task_id: toolCallId,
              task_type: "bash",
              status: "running",
              command,
            },
          },
        });
        writeJsonRpcNotification("_x.ai/session/prompt_complete", {
          sessionId: requestedSessionId,
          promptId: promptIdFromRequestMeta(request) ?? "mock-xai-prompt-1",
          stopReason: "end_turn",
          agentResult: null,
        });
        return yield* Effect.never;
      }

      if (emitBackgroundToolDuringAnswer) {
        // A command backgrounded earlier reports progress and then finishes
        // while the next answer is still streaming.
        const toolCallId = "background-1";
        const say = (text: string) =>
          agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          });
        const progress = (status: "in_progress" | "completed", stdout: string) =>
          agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status,
              rawOutput: { stdout },
            },
          });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "sleep 3 && echo done" },
          },
        });
        yield* say("| a | b |\n|---|---|\n| 1 ");
        yield* progress("in_progress", ".");
        yield* say("| x |\n");
        yield* progress("completed", "done");
        yield* say("| 2 | y |\n");
        // Agents can repeat a terminal update after the call finished.
        yield* progress("completed", "done");
        yield* say("| 3 | z |");
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitInterleavedAssistantToolCalls) {
        const toolCallId = "tool-call-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "before tool" },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              command: ["echo", "hello"],
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: {
              exitCode: 0,
              stdout: "hello",
              stderr: "",
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "after tool" },
          },
        });

        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitElicitation || emitMcpToolApprovalElicitation) {
        const response = yield* agent.client.elicit({
          sessionId: requestedSessionId,
          message: "Approve this request?",
          mode: "form",
          requestedSchema: elicitationSchema
            ? decodeElicitationSchema(elicitationSchema)
            : {
                type: "object",
                properties: {
                  approved: { type: "boolean", title: "Approved" },
                },
              },
          ...(process.env.T3_ACP_ALLOW_OTHER === "1"
            ? { _meta: { "cognition.ai/allowOther": true } }
            : {}),
          ...(emitMcpToolApprovalElicitation
            ? { _meta: { codex_approval_kind: "mcp_tool_call" } }
            : {}),
        });
        if (elicitationResponseLogPath)
          NodeFS.appendFileSync(elicitationResponseLogPath, `${encodeJson(response)}\n`, "utf8");
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitUrlElicitation) {
        yield* agent.client.elicit({
          sessionId: requestedSessionId,
          message: "Open authentication page",
          mode: "url",
          url: "https://example.com/auth",
          elicitationId: "url-elicitation-1",
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (qaFixture) {
        if (promptMentions(request.prompt, "qa:mode-smart")) {
          currentModeId = "smart";
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
          });
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "qa-inspect",
            title: "Inspect QA fixture",
            kind: "read",
            status: "completed",
            rawInput: { path: "fixture.txt" },
            content: [
              { type: "content", content: { type: "text", text: "Sandbox fixture is ready." } },
            ],
          },
        });
      }

      if (emitToolCalls || (qaFixture && promptMentions(request.prompt, "qa:approval"))) {
        const toolCallId = "tool-call-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              command: ["cat", "server/package.json"],
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          },
        });

        const permissionOptions: Array<AcpSchema.PermissionOption> = [
          { optionId: permissionOptionIds.allowOnce, name: "Allow once", kind: "allow_once" },
          ...(omitAllowAlways
            ? []
            : [
                {
                  optionId: permissionOptionIds.allowAlways,
                  name: "Allow always",
                  kind: "allow_always" as const,
                },
              ]),
          { optionId: permissionOptionIds.rejectOnce, name: "Reject", kind: "reject_once" },
        ];

        let cancelled = cancelledSessions.delete(requestedSessionId);
        for (let index = 0; index < permissionRequestCount; index++) {
          const command =
            index > 0
              ? (process.env.T3_ACP_SECOND_PERMISSION_COMMAND ?? "cat server/package.json")
              : "cat server/package.json";
          const permission = yield* agent.client.requestPermission({
            sessionId: requestedSessionId,
            title: process.env.T3_ACP_PERMISSION_TITLE ?? `\`${command}\``,
            subject: {
              type: "tool_call",
              toolCall: {
                toolCallId: index === 0 ? toolCallId : `${toolCallId}-${index + 1}`,
                title: process.env.T3_ACP_PERMISSION_TITLE ?? `\`${command}\``,
                kind: "execute",
                status: "pending",
                rawInput: {
                  variant: "Bash",
                  command,
                  description: index === 0 ? "Read package metadata" : "Read it again",
                },
                content: [
                  {
                    type: "content",
                    content: {
                      type: "text",
                      text: `Not in allowlist: ${command}`,
                    },
                  },
                ],
              },
            },
            options: permissionOptions,
          });
          cancelled =
            cancelled ||
            cancelledSessions.delete(requestedSessionId) ||
            permission.outcome.outcome === "cancelled";
          if (cancelled) {
            break;
          }
        }

        if (hangAfterPermission) {
          return yield* Effect.never;
        }

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "completed",
            rawOutput: {
              exitCode: 0,
              stdout: '{ "name": "t3" }',
              stderr: "",
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "hello from mock" },
          },
        });

        return yield* finishPrompt(requestedSessionId, cancelled ? "cancelled" : "end_turn");
      }

      if (emitGenericToolPlaceholders) {
        const toolCallId = "tool-call-generic-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Read File",
            kind: "read",
            status: "pending",
            rawInput: {},
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: {
              content: "package.json\n",
            },
          },
        });

        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      // In-turn monitor + TaskOutput hydrate, then a late post-finalize
      // duplicate terminal TaskOutput for the same task. Exercises the
      // already-handled short-circuit: must not pin hasPendingBackgroundWork.
      if (emitInTurnTaskOutputThenLateDuplicate) {
        const monitorToolCallId = "tool-call-monitor-1";
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorToolCallId,
            title: "Monitor: mock background task",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorToolCallId,
            status: "in_progress",
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-1",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-monitor-1" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-1",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "Monitor listing ready in-turn." },
          },
        });
        // After deferred finalize (~2s) clears activeTurn, re-emit a terminal
        // TaskOutput for the same task so bufferPostSettleWake sees
        // alreadyHandledToolUpdate with a non-empty wake path.
        yield* Effect.gen(function* () {
          yield* Effect.sleep("2500 millis");
          yield* Effect.sync(() => {
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tool-call-fetch-1",
                title: "get_command_or_subagent_output",
                kind: "other",
                status: "completed",
                rawOutput: { output: "MONITOR_LISTING_TOKEN_LATE" },
              },
            });
          });
        }).pipe(Effect.forkDetach);
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitPostSettleMonitorFlow) {
        const monitorToolCallId = "tool-call-monitor-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorToolCallId,
            title: "Monitor: mock background task",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: monitorToolCallId,
            status: "in_progress",
          },
        });

        // After the prompt settles, replay the CLI-injected monitor-event
        // turn: end notice, TaskOutput hydration, then (once the trigger
        // file exists) the report chunk. Detached fiber on the real clock;
        // it outlives the prompt handler.
        yield* Effect.gen(function* () {
          yield* Effect.sleep("150 millis");
          yield* Effect.sync(() => {
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: "mock-user-message",
                content: {
                  type: "text",
                  text: 'Monitor "task-monitor-1" ended: [monitor ended: exit 0]',
                },
              },
            });
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tool-call-fetch-1",
                title: "get_command_or_subagent_output",
                kind: "other",
                status: "pending",
                rawInput: { task_id: "task-monitor-1" },
              },
            });
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tool-call-fetch-1",
                status: "completed",
                rawOutput: { output: "MONITOR_LISTING_TOKEN" },
              },
            });
          });
          if (injectedReportTriggerPath === undefined) return;
          while (!(yield* Effect.sync(() => NodeFS.existsSync(injectedReportTriggerPath)))) {
            yield* Effect.sleep("20 millis");
          }
          yield* Effect.sync(() => {
            writeJsonRpcNotification("session/update", {
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "mock-agent-message",
                content: { type: "text", text: "Monitor finished. MONITOR_REPORT_TOKEN" },
              },
            });
          });
        }).pipe(Effect.forkDetach);

        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitAskQuestion) {
        yield* agent.client.extRequest("cursor/ask_question", {
          toolCallId: "ask-question-tool-call-1",
          title: "Question",
          questions: [
            {
              id: "scope",
              prompt: "Which scope?",
              options: [
                { id: "workspace", label: "Workspace" },
                { id: "session", label: "Session" },
              ],
            },
          ],
        });

        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitXAiAskUserQuestion || emitXAiAskUserQuestionThenHang) {
        const result = yield* agent.client.extRequest("_x.ai/ask_user_question", {
          method: "x.ai/ask_user_question",
          params: {
            sessionId: requestedSessionId,
            toolCallId: "ask-user-question-tool-call-1",
            questions: [
              {
                question: "Which scope should Grok use?",
                multiSelect: null,
                options: [
                  { label: "Workspace", description: "Use the current workspace" },
                  { label: "Session", description: "Only use this session" },
                ],
              },
            ],
            mode: "default",
          },
        });
        if (typeof result !== "object" || result === null || !("outcome" in result)) {
          throw new Error("Expected _x.ai/ask_user_question response outcome.");
        }
        if (result.outcome === "cancelled") {
          return yield* finishPrompt(requestedSessionId, "end_turn");
        }
        if (
          result.outcome !== "accepted" ||
          !("answers" in result) ||
          typeof result.answers !== "object" ||
          result.answers === null
        ) {
          throw new Error("Expected accepted _x.ai/ask_user_question response answers.");
        }

        if (emitXAiAskUserQuestionThenHang) {
          return yield* Effect.never;
        }

        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitXAiPlanMdWrite) {
        // Match Grok's real session layout so isGrokPlanMarkdownPath accepts it.
        const planRoot = process.env.T3_ACP_PLAN_ROOT ?? "/tmp/mock-home/.grok";
        const planPath = `${planRoot}/sessions/${requestedSessionId}/plan.md`;
        const planBody = "# Mock plan\n\n- Write the feature\n- Add a test\n- Ship it\n";
        // enter_plan_mode first so the adapter arms planModeActive.
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "enter-plan-mode-1",
            title: "enter_plan_mode",
            kind: "other",
            status: "completed",
            rawInput: { variant: "EnterPlanMode" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "plan-md-write-1",
            title: "write",
            kind: "edit",
            status: "pending",
            rawInput: { file_path: planPath, content: planBody },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "plan-md-write-1",
            kind: "edit",
            status: "completed",
            title: `Write \`${planPath}\``,
            rawInput: { file_path: planPath, content: planBody },
            content: [
              {
                type: "diff",
                path: planPath,
                oldText: "",
                newText: planBody,
              },
            ],
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitXAiExitPlanMode) {
        const result = yield* agent.client.extRequest("_x.ai/exit_plan_mode", {
          method: "x.ai/exit_plan_mode",
          params: {
            sessionId: requestedSessionId,
            toolCallId: "exit-plan-mode-tool-call-1",
            planContent: "# Exit plan\n\n- Step one\n- Step two\n",
          },
        });
        if (typeof result !== "object" || result === null || !("outcome" in result)) {
          throw new Error("Expected _x.ai/exit_plan_mode response outcome.");
        }
        if (
          result.outcome !== "abandoned" &&
          result.outcome !== "approved" &&
          result.outcome !== "request_changes"
        ) {
          throw new Error(
            `Expected exit_plan_mode outcome abandoned|approved|request_changes, got ${String(result.outcome)}`,
          );
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      if (emitForeignSessionUpdates) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "root before child" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: "mock-child-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "child content" },
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: "mock-child-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "child-tool-call-1",
            title: "Child-only tool",
            kind: "other",
            status: "pending",
            rawInput: {},
          },
        });
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: " root after child" },
          },
        });
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      yield* agent.client.sessionUpdate({
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "mock-plan",
            entries: [
              {
                content: "Inspect mock ACP state",
                priority: "high",
                status: "completed",
              },
              {
                content: "Implement the requested change",
                priority: "high",
                status: "in_progress",
              },
            ],
          },
        },
      });

      const reply =
        promptResponseText ??
        (qaFixture
          ? promptMentions(request.prompt, "qa:markdown")
            ? QA_MARKDOWN_REPLY
            : (qaSaid(request.prompt) ??
              "QA sandbox ready. This is a canned reply from the local fixture.")
          : "hello from mock");
      if (process.env.T3_ACP_RECITE_INSTRUCTIONS === "1") {
        const firstBlock = request.prompt.find((block) => block.type === "text");
        const sentInstructions =
          firstBlock?.type === "text" && typeof firstBlock.text === "string"
            ? /^<t3_code_instructions>\n([\s\S]*?)\n<\/t3_code_instructions>\n/.exec(
                firstBlock.text,
              )?.[1]
            : undefined;
        // AntigravityInstructionEcho requires a 320-character multi-line verbatim match.
        const minRecitationChars = 320;
        const start =
          sentInstructions === undefined
            ? 0
            : Math.min(71, Math.max(0, sentInstructions.length - minRecitationChars));
        const echo = sentInstructions?.slice(start, start + 439);
        if (echo === undefined || echo.length < minRecitationChars || !echo.includes("\n")) {
          throw new Error(
            `The recitation fixture requires at least ${minRecitationChars} multi-line ACP instruction chars (got ${sentInstructions?.length ?? 0}).`,
          );
        }
        for (const [messageId, text] of [
          ["reply", reply],
          ["recitation", echo.slice(0, 180)],
          ["recitation", echo.slice(180)],
          ["another-item", "<SYSTEM_MESSAGE>\nInvented result."],
        ] as const) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text },
            },
          });
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }
      for (const text of responseChunks === undefined
        ? [reply]
        : decodeResponseChunks(responseChunks)) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text },
          },
        });
      }

      return yield* finishPrompt(requestedSessionId, "end_turn");
    }),
  );

  yield* agent.handleUnknownExtRequest((method, params) => {
    if (qaSteering && method === "_session/steering") {
      if (
        !params ||
        typeof params !== "object" ||
        !("sessionId" in params) ||
        typeof params.sessionId !== "string" ||
        !heldQaSessions.has(params.sessionId) ||
        !("prompt" in params) ||
        !Array.isArray(params.prompt) ||
        typeof params.prompt[0]?.text !== "string"
      )
        return Effect.succeed({ outcome: "promptRequired" });
      // Record delivery to a live fixture, independently of the app's optimistic row.
      const receipt = /qa:receipt=([a-f0-9-]{36})/u.exec(params.prompt[0].text);
      if (receipt) NodeFS.appendFileSync(qaSteering, receipt[1] + "\n", { mode: 0o600 });
      return Effect.succeed({ outcome: "injected" });
    }
    if (antigravityWakeSteer && method === "_test/complete-antigravity-command") {
      return Effect.gen(function* () {
        yield* agent.client.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_fetch",
            status: "completed",
            rawOutput: { output: "done", exit_code: 0 },
          },
        });
        return {};
      });
    }
    if (antigravityWakeSteer && method === "_test/finish-antigravity-wake") {
      return sayAntigravity(sessionId, "WAKE_END").pipe(
        Effect.andThen(antigravityUsage(sessionId)),
        Effect.andThen(Deferred.succeed(wakeReplyEnded, undefined)),
        Effect.as({}),
      );
    }
    if (antigravityWakeSteer && method === "_test/finish-antigravity-steer") {
      return Deferred.succeed(steerResponseReleased, undefined).pipe(Effect.as({}));
    }
    if (method === "_test/environment") {
      return Effect.succeed({
        inherited: process.env.T3_ACP_RUNTIME_AMBIENT === "sentinel",
        explicit: process.env.T3_ACP_RUNTIME_EXPLICIT === "kept",
      });
    }
    if (method === "_test/release-resume") {
      return Deferred.succeed(resumeRelease, undefined).pipe(Effect.as({}));
    }
    if (method === "_test/finish-cancel") {
      return Deferred.succeed(nativeCancelRelease, undefined).pipe(Effect.as({}));
    }
    if (method === "_test/emit-update") {
      return agent.client
        .sessionUpdate(params as AcpSchema.SessionNotification)
        .pipe(Effect.as({}));
    }
    if (method === "_test/startup-metadata") {
      return Effect.gen(function* () {
        for (const [metadataSessionId, commandName, modeId] of [
          [sessionId, "plan", "code"],
          ["child-session", "foreign-command", "ask"],
        ] as const) {
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: commandName, description: "Native command" }],
            },
          });
          currentModeId = modeId;
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: configOptions().map((option) =>
                option.type === "select" && option.category === "model"
                  ? {
                      ...option,
                      currentValue: metadataSessionId === sessionId ? "gpt-5.4" : "default",
                    }
                  : option,
              ),
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Startup transcript must not replay." },
            },
          });
        }
        return {};
      });
    }
    if (method === "cursor/list_available_models") {
      return Effect.succeed({
        models: availableModels(),
      });
    }

    if (method !== "session/mode/set") {
      return Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
    }

    const nextModeId =
      typeof params === "object" &&
      params !== null &&
      "modeId" in params &&
      typeof params.modeId === "string"
        ? params.modeId
        : typeof params === "object" &&
            params !== null &&
            "mode" in params &&
            typeof params.mode === "string"
          ? params.mode
          : undefined;
    const requestedSessionId =
      typeof params === "object" &&
      params !== null &&
      "sessionId" in params &&
      typeof params.sessionId === "string"
        ? params.sessionId
        : sessionId;

    if (typeof nextModeId === "string" && nextModeId.trim()) {
      currentModeId = nextModeId.trim();
      return agent.client
        .sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId,
          },
        })
        .pipe(Effect.as({}));
    }

    return Effect.succeed({});
  });

  yield* agent.handleUnknownExtNotification((method) =>
    method === "_test/exit" ? Effect.sync(() => process.exit(19)) : Effect.void,
  );

  // Exit once stdin closes (e.g. parent test runner or QA sandbox exits) instead of
  // hanging forever on Effect.never as a PPID-1 orphan.
  return yield* Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void);
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      done();
      return;
    }
    process.stdin.once("end", done);
    process.stdin.once("close", done);
    return Effect.sync(() => {
      process.stdin.off("end", done);
      process.stdin.off("close", done);
    });
  });
}).pipe(
  Effect.provide(
    EffectAcpAgent.layerStdio(
      requestLogPath
        ? {
            logIncoming: true,
            logger: (event) => {
              if (event.direction !== "incoming" || event.stage !== "raw") {
                return Effect.void;
              }
              if (typeof event.payload !== "string") {
                return Effect.void;
              }
              const payload = event.payload;
              return Effect.sync(() => {
                NodeFS.appendFileSync(
                  requestLogPath,
                  payload.endsWith("\n") ? payload : `${payload}\n`,
                  "utf8",
                );
              });
            },
          }
        : {},
    ),
  ),
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(program);
