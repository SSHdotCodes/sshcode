import { sessionModelStateFromInitialize } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  XAiPromptFailureText,
  isXAiTaskCompletedWakeNotification,
  isXAiWakeReportNotification,
  xAiReplyStartsWork,
  xAiRateLimitedErrorCode,
} from "./xaiAcpExtension.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  defaultInstanceIdForDriver,
  MessageId,
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type RuntimeMode,
} from "@t3tools/contracts";
import { GrokSettings } from "../settings.ts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import {
  thinkingLevelCandidates,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  applyGrokAcpModelSelection,
  currentGrokModelIdFromSessionSetup,
  GROK_DEFAULT_MODEL_SLUG,
  grokApprovalOptions,
  grokModelIdForSpeed,
  makeGrokAcpRuntime,
  resolveGrokAcpBaseModelId,
} from "./acpSupport.ts";
import { grokReasoningOptionsFromModel } from "./status.ts";
import {
  extractGrokPlanMarkdownFromToolCallData,
  extractXAiAcpBackgroundToolMutation,
  extractXAiAcpSubagentEndNotice,
  extractXAiAcpSubagentUpdate,
  extractXAiAskUserQuestionIdentity,
  extractXAiAskUserQuestions,
  extractXAiBackgroundTaskCompletion,
  extractXAiKilledBackgroundTasks,
  xAiBackgroundShellTaskId,
  extractXAiMonitorTaskId,
  isXAiPersistentMonitor,
  extractXAiExitPlanMarkdown,
  registerXAiSessionUpdates,
  makeXAiAskUserQuestionCancelledResponse,
  makeXAiAskUserQuestionResponse,
  normalizeXAiAcpToolCallState,
  registerXAiBackgroundTaskTracking,
  registerXAiMcpServerStatus,
  XAiAskUserQuestionRequest,
  XAiExitPlanModeRequest,
  XAI_PLAN_TAKEN,
  isXAiPlanHandIn,
  unwrapExitPlanModeParams,
  writesGrokPlanFile,
} from "./xaiAcpExtension.ts";
import { makeGrokEnvironment } from "./home.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { acpRequestErrorMessage } from "@t3tools/provider-acp/server/failure";
import { bindGrokSideChatRuntime, openGrokSideChat } from "./grokSideChat.ts";

export const GROK_PROVIDER = ProviderDriverKind.make("grok");
const GROK_DRIVER_KIND = GROK_PROVIDER;
export const GROK_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(GROK_DRIVER_KIND);
const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});
const interjectionQueued = Schema.Struct({ status: Schema.Literal("queued") });
const steerSettled = Schema.Struct({
  sessionId: Schema.String,
  interjectionId: MessageId,
  state: Schema.String,
});
const isInterjectionQueued = Schema.is(
  Schema.Union([
    interjectionQueued,
    Schema.Struct({ status: Schema.optional(Schema.Never), result: interjectionQueued }),
  ]),
);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const GrokProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsActiveSteering: true,
  },
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canReadThreadSnapshot: true,
    canForkThread: false,
    canForkFromTurn: false,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  checkpointing: {
    ...AcpProviderCapabilitiesV2.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface GrokAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: GrokSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly hostPlatform: NodeJS.Platform;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

const registerGrokAcpExtensions: NonNullable<AcpAdapterV2Flavor["registerExtensions"]> = (
  context,
) => {
  const { runtime, requestUserInput, captureProposedPlan, lastProposedPlanMarkdown } = context;
  return registerXAiBackgroundTaskTracking(runtime, context.applyBackgroundTaskMutation).pipe(
    Effect.andThen(registerXAiSessionUpdates(context)),
    // Grok 2 marks delivery between replies without sending response_completed.
    Effect.andThen(
      Effect.forEach(
        ["_x.ai/session/steer_settled", "x.ai/session/steer_settled"],
        (method) =>
          runtime.handleExtNotification(
            method,
            steerSettled,
            ({ sessionId, interjectionId, state }) =>
              state === "delivered"
                ? context.steerRead({ sessionId, messageId: interjectionId })
                : Effect.void,
          ),
        { discard: true },
      ),
    ),
    Effect.andThen(registerXAiMcpServerStatus(runtime, context.reportMcpServer)),
    Effect.andThen(registerGrokAskUserQuestionExtensions({ runtime, requestUserInput })),
    Effect.andThen(
      registerGrokExitPlanModeExtensions({
        runtime,
        captureProposedPlan,
        lastProposedPlanMarkdown,
      }),
    ),
  );
};

/**
 * Grok intercepts exit_plan_mode and reverse-requests client approval. Capture
 * the plan into T3's proposed-plan card and send the native gate back so the
 * turn does not hang (#8358; mirrors the Claude ExitPlanMode pattern). Plan
 * content preference: the request payload, then the plan.md contents sniffed
 * from tool calls this turn, then the empty-state placeholder.
 */
const registerGrokExitPlanModeExtensions = ({
  runtime,
  captureProposedPlan,
  lastProposedPlanMarkdown,
}: Pick<
  AcpAdapterV2ExtensionContext,
  "runtime" | "captureProposedPlan" | "lastProposedPlanMarkdown"
>) =>
  Effect.forEach(
    ["x.ai/exit_plan_mode", "_x.ai/exit_plan_mode"] as const,
    (method) =>
      runtime.handleExtRequest(method, XAiExitPlanModeRequest, (params) =>
        Effect.gen(function* () {
          const fallback = yield* lastProposedPlanMarkdown;
          yield* captureProposedPlan({
            planMarkdown: extractXAiExitPlanMarkdown(params, fallback),
          });
          // Grok can have gone into plan mode by itself. There it would refuse every edit of the
          // next message, also when that one says to carry out the plan.
          yield* runtime
            .request("session/set_mode", {
              sessionId: unwrapExitPlanModeParams(params).sessionId,
              modeId: "default",
            })
            .pipe(Effect.timeout("5 seconds"), Effect.ignore);
          return XAI_PLAN_TAKEN;
        }),
      ),
    { discard: true },
  );

/** Shows Grok's own question tool as a question card and hands the answer back. */
export const registerGrokAskUserQuestionExtensions = ({
  runtime,
  requestUserInput,
}: Pick<AcpAdapterV2ExtensionContext, "runtime" | "requestUserInput">) =>
  Effect.forEach(
    ["x.ai/ask_user_question", "_x.ai/ask_user_question"] as const,
    (method) =>
      runtime.handleExtRequest(method, XAiAskUserQuestionRequest, (params, requestContext) => {
        const identity = extractXAiAskUserQuestionIdentity(params);
        return requestUserInput(
          {
            nativeItemId: `${identity.sessionId}:xai-question:${identity.toolCallId}`,
            nativeRequestId: identity.toolCallId,
            questions: extractXAiAskUserQuestions(params),
          },
          requestContext,
        ).pipe(
          Effect.flatMap(({ acknowledgeNativeResponse, answers }) =>
            Effect.succeed(
              answers === null
                ? makeXAiAskUserQuestionCancelledResponse()
                : makeXAiAskUserQuestionResponse(params, answers),
            ).pipe(Effect.tap(() => acknowledgeNativeResponse)),
          ),
        );
      }),
    { discard: true },
  );

/**
 * Grok's permission mode is fixed at launch. Explicit approval or sandbox
 * overrides launch it asking, so every mutating prompt reaches T3's policy
 * check instead of being bypassed by always-approve or Grok's auto classifier.
 */
export function grokLaunchRuntimeMode(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): RuntimeMode {
  return runtimePolicy.approvalPolicy === undefined && runtimePolicy.sandboxPolicy === undefined
    ? runtimePolicy.runtimeMode
    : "approval-required";
}

/** The capability id the composer stores Grok's reasoning effort under. */
const GROK_REASONING_EFFORT_OPTION_ID = "reasoningEffort";

// Protocol 1 sends the effort as `session/set_model` metadata on every call: that response
// carries no config options, so there is no live effort to compare against. Newer protocols
// write the `thought_level` config option after the model switch. An effort the model does
// not offer, or that Grok refuses, is skipped with a warning and Grok's default applies.
const applyGrokSessionModelSelection: NonNullable<AcpAdapterV2Flavor["applyModelSelection"]> =
  Effect.fn("GrokAdapter.applyModelSelection")(function* ({
    runtime,
    reportEffortFallback,
    startResult,
    modelSelection,
  }) {
    const pickedModelId = resolveGrokAcpBaseModelId(modelSelection.model);
    // Fast mode runs the model's fast variant, which Grok offers as a model of its own.
    const requestedFast = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
    const withSpeed = (offeredModelIds: ReadonlySet<string>) =>
      pickedModelId === GROK_DEFAULT_MODEL_SLUG
        ? pickedModelId
        : grokModelIdForSpeed(pickedModelId, requestedFast, offeredModelIds);
    const requestedEffort = getModelSelectionStringOptionValue(
      modelSelection,
      GROK_REASONING_EFFORT_OPTION_ID,
    );
    const skipEffort = (detail: string) =>
      Effect.logWarning("Grok session skipped the requested reasoning effort", {
        sessionId: startResult.sessionId,
        reasoningEffort: requestedEffort,
        detail,
      });

    if (startResult.initializeResult.protocolVersion === 1) {
      const setup = startResult.sessionSetupResult;
      const currentModelId = currentGrokModelIdFromSessionSetup(setup);
      const requestedModelId = withSpeed(
        new Set(setup.models?.availableModels.map((model) => model.modelId.trim()) ?? []),
      );
      const targetModelId =
        requestedModelId === GROK_DEFAULT_MODEL_SLUG ? currentModelId : requestedModelId;
      const targetModel = setup.models?.availableModels.find(
        (model) => model.modelId.trim() === targetModelId,
      );
      const offeredEfforts =
        targetModel === undefined
          ? []
          : grokReasoningOptionsFromModel(targetModel).options.map((option) => option.value);
      const apply = (requestedReasoningEffort: string | undefined) =>
        applyGrokAcpModelSelection({
          runtime,
          currentModelId,
          requestedModelId,
          requestedReasoningEffort,
          mapError: (cause) => cause,
        });
      if (requestedEffort !== undefined && targetModel?._meta?.supportsReasoningEffort === false) {
        reportEffortFallback(requestedEffort, undefined);
        return yield* apply(undefined);
      }
      if (requestedEffort !== undefined) {
        const candidates = offeredEfforts.length
          ? thinkingLevelCandidates(requestedEffort, offeredEfforts)
          : [requestedEffort];
        for (const value of candidates) {
          const result = yield* apply(value).pipe(
            Effect.map((model) => ({ model })),
            Effect.catchTags({ AcpRequestError: () => Effect.succeed(null) }),
          );
          if (result) {
            if (value !== requestedEffort) reportEffortFallback(requestedEffort, value);
            return result.model;
          }
        }
        if (offeredEfforts.length) reportEffortFallback(requestedEffort, undefined);
      }
      return yield* apply(undefined);
    }

    const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
    const configuredModel = modelOption?.currentValue;
    const requestedModelId = withSpeed(
      new Set(
        (modelOption?.options ?? []).flatMap((entry) =>
          "options" in entry ? entry.options.map((option) => option.value) : [entry.value],
        ),
      ),
    );
    const appliedModelId = yield* applyGrokAcpModelSelection({
      runtime: { setSessionModel: (model) => runtime.setModel(model).pipe(Effect.as({})) },
      currentModelId: typeof configuredModel === "string" ? configuredModel : undefined,
      requestedModelId,
      mapError: (cause) => cause,
    });
    if (requestedEffort === undefined) {
      return appliedModelId;
    }
    // Read after the model switch: the effort choices belong to the new model.
    const effortOption = (yield* runtime.getConfigOptions).find(
      (option) => option.type === "select" && option.category === "thought_level",
    );
    if (effortOption === undefined) {
      yield* skipEffort("the session has no reasoning effort option");
      return appliedModelId;
    }
    if (effortOption.type === "select") {
      const offered = effortOption.options.flatMap((entry) =>
        "options" in entry ? entry.options.map((choice) => choice.value) : [entry.value],
      );
      for (const value of thinkingLevelCandidates(requestedEffort, offered)) {
        const accepted = yield* runtime
          .setConfigOption(effortOption.id, value)
          .pipe(
            Effect.as(true),
            Effect.catchTags({ AcpRequestError: () => Effect.succeed(false) }),
          );
        if (accepted) {
          if (value !== requestedEffort) reportEffortFallback(requestedEffort, value);
          return appliedModelId;
        }
      }
      reportEffortFallback(requestedEffort, undefined);
    }
    return appliedModelId;
  });

/** Grok defers MCP schemas behind search_tool, so its first prompt carries the tool index. */
export const grokMcpDiscoveryInstructions = (catalog: string) =>
  `Available t3-code MCP tools. Load a deferred schema with search_tool using its exact name and limit 1. Pass the returned name to use_tool.\n${catalog}`;

/** The flavor runs Grok's launcher through the adapter's spawner. */
export function makeGrokAcpAdapterFlavor(
  options: GrokAdapterV2Options,
  homeDirectory: string,
): AcpAdapterV2Flavor {
  const planPathHost = {
    platform: options.hostPlatform,
    environment: options.environment,
    homeDirectory,
  };
  return {
    driver: GROK_PROVIDER,
    runtimeHarness: "Grok",
    capabilities: GrokProviderCapabilitiesV2,
    supportsImageSteering: true,
    steerWaitsForNextReply: true,
    steer: ({ runtime, sessionId, text, images, messageId, providerThreadId, providerTurnId }) =>
      Effect.gen(function* () {
        const unsupported = new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
          driver: GROK_PROVIDER,
          providerThreadId,
        });
        // Grok's interjection buffer drains at a safe point. sendNow instead
        // cancels the model turn, so it must never be used for ordinary steering.
        const payload = {
          sessionId,
          text,
          interjectionId: messageId,
          ...(images?.length ? { content: images } : {}),
        };
        const result = yield* runtime.request("_x.ai/interject", payload).pipe(
          Effect.catchIf(
            (cause) => isAcpRequestError(cause) && cause.code === -32601,
            () => runtime.request("x.ai/interject", payload),
          ),
          Effect.mapError((cause) =>
            isAcpRequestError(cause)
              ? unsupported
              : new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: GROK_PROVIDER,
                  providerThreadId,
                  providerTurnId,
                  cause,
                }),
          ),
        );
        if (!isInterjectionQueued(result)) {
          return yield* unsupported;
        }
      }),
    reportsPerTurnPromptUsage: true,
    interruptPromptOnCancel: false,
    // User Stop (requestRuntimeRestart) still hard-kills the process group and
    // respawns so existing background tasks stop too. Older 0.2.x builds could
    // detach a cancelled foreground command (E3 harness 2026-07-18); current
    // source kills foreground work but intentionally preserves already-
    // backgrounded tasks. Explicit restarts omit requestRuntimeRestart and
    // stay soft: session/cancel
    // carries cancelTrigger=ctrl_c, the session survives, and background work
    // remains available to the replacement turn.
    restartRuntimeAfterInterrupt: true,
    terminateRuntimeProcessGroupOnInterrupt: true,
    // Explicit restarts on a settled turn additionally skip session/cancel so
    // fire-and-forget subagents survive the steer (E1 harness confirmed the
    // Grok CLI accepts a concurrent session/prompt in that state).
    preserveRuntimeOnSettledInterrupt: true,
    reportsQuietModel: true,
    // Grok ACP initialize reports promptCapabilities.image:false but the agent
    // still accepts image content blocks (verified with real screenshots).
    extractContextUsage(notification, session) {
      const used = notification._meta?.totalTokens;
      if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return undefined;
      const models =
        session?.sessionSetupResult.models ??
        (session && sessionModelStateFromInitialize(session.initializeResult));
      const selected = models?.availableModels.find(
        (model) => model.modelId === models.currentModelId,
      );
      const limit = selected?._meta?.totalContextTokens;
      return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
        ? { usedTokens: used, maxTokens: limit }
        : { usedTokens: used };
    },
    supportsImagePrompts: true,
    supportsCompaction: true,
    mcpDiscoveryInstructions: grokMcpDiscoveryInstructions,
    resolveModelId: (selection) => resolveGrokAcpBaseModelId(selection.model),
    applyModelSelection: applyGrokSessionModelSelection,
    ownedModelOptionIds: [GROK_REASONING_EFFORT_OPTION_ID],
    makeRuntime: (runtimeInput) => {
      const { runtimePolicy, ...input } = runtimeInput;
      const created =
        options.makeRuntime?.(runtimeInput) ??
        makeGrokAcpRuntime({
          ...input,
          interruptPromptOnCancel: input.interruptPromptOnCancel ?? false,
          grokSettings: options.settings,
          environment: {
            ...options.environment,
            ...input.processEnvironment,
            ...(options.settings.homePath.trim()
              ? { GROK_HOME: options.environment.GROK_HOME }
              : {}),
          },
          runtimeMode: grokLaunchRuntimeMode(runtimePolicy),
        });
      // The wrapper records the process after start so /btw can call it.
      return created.pipe(Effect.flatMap(bindGrokSideChatRuntime));
    },
    // In its Auto mode Grok decides routine actions itself and only asks about
    // what its classifier blocked, so every prompt it sends goes to the user
    // unless Plan mode denies the edit outright.
    permissionDisposition: (policy, request) => {
      const base = acpPermissionDisposition(policy, request);
      if (policy.interactionMode === "plan" && base === "deny") return "deny";
      return grokLaunchRuntimeMode(policy) === "auto" ? "ask" : base;
    },
    approvalOptions: grokApprovalOptions,
    promptFailure: (cause) =>
      makeProviderFailure({
        cause,
        ...(isAcpRequestError(cause)
          ? {
              // Grok's own failure text rides on the cause; makeProviderFailure
              // redacts and bounds it before it reaches the user.
              message:
                cause.cause instanceof XAiPromptFailureText
                  ? cause.cause.message
                  : acpRequestErrorMessage(cause),
              code: String(cause.code),
              class:
                cause.code === -32000
                  ? "authentication_error"
                  : cause.code === xAiRateLimitedErrorCode
                    ? "usage_limit"
                    : "provider_error",
            }
          : { class: "provider_error" }),
      }),
    registerExtensions: registerGrokAcpExtensions,
    extractSubagentUpdate: extractXAiAcpSubagentUpdate,
    extractSubagentEndNotice: extractXAiAcpSubagentEndNotice,
    normalizeToolCall: normalizeXAiAcpToolCallState,
    omitToolCall: isXAiPlanHandIn,
    todoListUpdatesAreSnapshots: true,
    // Show the plan while Grok is still writing it: plan.md writes under the
    // Grok session dir surface as the proposed-plan card before exit (#8358).
    extractProposedPlanMarkdown: (toolCall) =>
      extractGrokPlanMarkdownFromToolCallData(toolCall.data, planPathHost),
    planFile: (toolCall) => (writesGrokPlanFile(toolCall, planPathHost) ? {} : undefined),
    isBackgroundCommandTool: (tool) => xAiBackgroundShellTaskId(tool) !== undefined,
    extractBackgroundTaskId: extractXAiMonitorTaskId,
    extractBackgroundToolMutation: extractXAiAcpBackgroundToolMutation,
    extractBackgroundTaskCompletion: (toolCall) => [
      ...extractXAiBackgroundTaskCompletion(toolCall),
      ...extractXAiKilledBackgroundTasks(toolCall),
    ],
    isPersistentBackgroundTool: isXAiPersistentMonitor,
    isProviderWakeNotification: isXAiTaskCompletedWakeNotification,
    isProviderWakeReport: isXAiWakeReportNotification,
    replyStartsWork: xAiReplyStartsWork,
    wakeOnDetachedRequest: true,
    subagentsAskUnderOwnSession: true,
    deferFinalizeForBackgroundWork: true,
    enablePostSettleContinuation: true,
    waitForWakeOutput: true,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeGrokAdapterV2 = Effect.fn("makeGrokAdapterV2")(function* (
  options: GrokAdapterV2Options,
) {
  const environment = yield* makeGrokEnvironment(options.settings, options.environment);
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeGrokAcpAdapterFlavor({ ...options, environment }, yield* HostProcess.HomeDirectory),
    selfInvocation: options.selfInvocation,
    environment,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapter.instanceId,
    driver: adapter.driver,
    getCapabilities: adapter.getCapabilities,
    planSelectionTransition: adapter.planSelectionTransition,
    openSession: adapter.openSession,
    openSideChat: openGrokSideChat,
  });
});

export type GrokAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const GrokAdapterV2Driver: ProviderAdapterDriver<GrokSettings, GrokAdapterV2DriverEnv> = {
  driverKind: GROK_DRIVER_KIND,
  configSchema: GrokSettings,
  defaultConfig: (): GrokSettings => DEFAULT_GROK_SETTINGS,
  create: Effect.fn("GrokAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<GrokSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const hostPlatform = yield* HostProcess.Platform;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeGrokAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        hostPlatform,
        selfInvocation,
        continuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: GROK_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: GROK_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Grok ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
