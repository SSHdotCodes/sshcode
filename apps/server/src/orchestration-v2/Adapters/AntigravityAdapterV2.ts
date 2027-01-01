import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
} from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ANTIGRAVITY_INLINE_MEDIA_BUDGET_BYTES,
  antigravityKeepsPromptOpenForBackgroundWork,
  antigravityMcpDiscoveryInstructions,
  antigravityModelOptions,
  antigravityPermissionMode,
  antigravitySteersWithPrompt,
  antigravitySupportsMcpDiscovery,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityMediaSpawner,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import { makeAntigravityFramingNote } from "../../provider/acp/AntigravityFramingNote.ts";
import { AntigravityTurnFramingFilter } from "../../provider/acp/AntigravityTurnFraming.ts";
import {
  type AntigravityLaunchCache,
  readAntigravityChildImages,
  readAntigravityChildrenAtWork,
  readAntigravityPromptBackgroundActivity,
  readAntigravityPendingReply,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import {
  makeAntigravityNativeTurnWatcher,
  makeAntigravityRetryWatcher,
} from "../../provider/acp/AntigravityNativeTurnError.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPrompt,
  antigravityCommandOutlivesPrompt,
  antigravityPromptFailure,
  antigravityPromptStopFailure,
  antigravityRetryFailure,
  antigravitySubagentInput,
  antigravitySubagentOutput,
  antigravityToolMayChangeSubagents,
  antigravitySwarmWorker,
  ANTIGRAVITY_IMAGE_GENERATOR_TYPE,
  ANTIGRAVITY_MEDIA_LIMIT_CODE,
  classifyAntigravitySubagentToolCall,
  extractAntigravityUserInputQuestion,
  isAntigravityOpenCommand,
  isAntigravityScheduleTool,
  isAntigravityTimerTool,
  makeAntigravityReadRepair,
  makeAntigravityStoppedTools,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityPromptUsage,
  antigravityPlanFile,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface AntigravityAdapterV2Options {
  readonly mediaSpawner?: AntigravityMediaSpawner;
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly environment?: NodeJS.ProcessEnv;
  /** Spawns the official agent with the instance's Google profile. */
  readonly makeRuntime: (
    input: Omit<AntigravityAcpRuntimeInput, "spawn" | "childProcessSpawner">,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  /** Serialises process ownership against sign-in and sign-out. */
  readonly withProcess: AntigravityAuth["withProcess"];
  /** Model to select for the provider default alias, from the manifest. */
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly childWorkDirectories?: ReadonlyArray<string>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
}

/** ACP reports Antigravity launches as tools without child session IDs. */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  const worker = antigravitySwarmWorker(toolCall);
  if (worker !== undefined) {
    const status =
      toolCall.status === "failed"
        ? "failed"
        : toolCall.status === "completed"
          ? "running"
          : "pending";
    return {
      nativeTaskId: toolCall.toolCallId,
      ...worker,
      model: worker.model ?? null,
      inheritParentModel: true,
      status,
      result:
        status === "failed"
          ? (antigravitySubagentOutput(toolCall) ?? toolCall.detail ?? null)
          : null,
    };
  }
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const input = antigravitySubagentInput(toolCall);
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      input.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      "Antigravity subagent batch",
    title: input.title ?? "Antigravity subagent batch",
    model: input.model ?? null,
    // agy's Model defaults to "inherit", the parent's model, and agy tells the agent to pass it.
    // Its image generator runs Google's image model whatever the chat runs.
    ...(input.model === undefined && input.typeName !== ANTIGRAVITY_IMAGE_GENERATOR_TYPE
      ? { inheritParentModel: true }
      : {}),
    ...(input.typeName === undefined ? {} : { nativeType: input.typeName }),
    status,
    childSessionId: null,
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

/** The services the Antigravity flavor runs its runtime and session files with. */
interface AntigravityFlavorServices {
  readonly crypto: Crypto.Crypto;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const launchCache: AntigravityLaunchCache = new Map();
  const watchRetries = makeAntigravityRetryWatcher({
    dataDirectories: options.childWorkDirectories ?? [],
    fileSystem: options.fileSystem,
    path: options.path,
  });
  // The attachments dir grant lets the agent read pasted files at the paths
  // the turn text references. It is a leaf directory of uploads. A session
  // without a workspace gets no workspace root rather than the server's cwd.
  const antigravityClientFileRoots = (cwd: string | null) =>
    cwd === null ? [options.host.paths.attachmentsDir] : [cwd, options.host.paths.attachmentsDir];
  const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
    Effect.gen(function* () {
      // AcpAdapterV2 owns the runtime scope; sign-in and sign-out stop the
      // process by closing a child of it, and the adapter respawns on the next turn.
      const scope = yield* Scope.fork(yield* Effect.scope);
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            clientFileReads: true,
            watchLinuxCommandStdin: true,
            additionalDirectories: [options.host.paths.attachmentsDir],
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (served === undefined || projectUpdate === undefined) return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: (payload, promptOptions) =>
          (promptOptions?.isSteer === true ? Effect.void : Effect.sync(reads.reset)).pipe(
            Effect.andThen(runtime.prompt(payload, promptOptions)),
          ),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) =>
            updates.withPermit(
              Effect.suspend(() => {
                const update = plans(reads.repair(notification));
                return update === undefined ? Effect.void : handler(update);
              }),
            ),
          );
        },
        start: () =>
          runtime.start().pipe(
            Effect.tap(
              (started) =>
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void,
            ),
          ),
      } satisfies typeof runtime;
    }).pipe(
      Effect.provideService(Crypto.Crypto, options.crypto),
      Effect.mapError((cause): EffectAcpErrors.AcpError =>
        cause._tag === "ProviderSetupError"
          ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
          : cause,
      ),
    );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    assistantTextGuard: {
      ...makeAntigravityFramingNote({ ...options, stateDir: options.host.paths.stateDir }),
      createFilter: (instructions) => new AntigravityTurnFramingFilter(instructions),
      notice: (model, session) => {
        const setup = session?.sessionSetupResult;
        const configs = setup?.configOptions ?? [];
        const nativeModel = configs.find((config) => config.id === "model");
        const selected =
          model === ANTIGRAVITY_DEFAULT_MODEL
            ? nativeModel?.type === "select"
              ? nativeModel.currentValue
              : setup?.models?.currentModelId
            : model;
        const name =
          antigravityModelOptions(configs).find((option) => option.value === selected)?.name ??
          setup?.models?.availableModels.find((option) => option.modelId === selected)?.name ??
          selected ??
          "Antigravity";
        return `${name} started writing a message as if it had arrived from you or a subagent. SSHCode cut the reply there; no such message was received.`;
      },
    },
    capabilities: AntigravityProviderCapabilitiesV2,
    mcpDiscoveryInstructions: antigravityMcpDiscoveryInstructions,
    supportsMcpDiscovery: antigravitySupportsMcpDiscovery,
    inlineMediaBudgetBytes: ANTIGRAVITY_INLINE_MEDIA_BUDGET_BYTES,
    buildPrompt: ({
      text,
      attachments,
      promptCapabilities,
      remainingInlineMediaBytes,
      agentInfo,
    }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        attachmentsDir: options.host.paths.attachmentsDir,
        promptCapabilities,
        remainingInlineMediaBytes,
        agentInfo,
        mediaSpawner: options.mediaSpawner,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),

    makeRuntime,
    // The runtime waits for the cancelled prompt's response before reusing this
    // session. A failed or timed-out cancellation must fail the resend.
    interruptPromptOnCancel: false,
    // Stop retires a prompt that may be one reply behind. Soft steering still
    // uses the live process, including its commands, timers and native agents.
    restartRuntimeAfterInterrupt: true,
    cancelAutoResumeBeforeRestart: true,
    // Loading history replays every tool call; resume restores the session
    // without the replay and is what the official client does.
    preferResumeSession: true,
    subagentsIdleOnTurnCompletion: true,
    ...(options.childWorkDirectories === undefined
      ? {}
      : {
          verifySilentReplyAfter: "10 seconds",
          readPromptBackgroundActivity: (sessionId, agentStartedAt) =>
            Effect.gen(function* () {
              for (const dataDirectory of options.childWorkDirectories ?? []) {
                const activity = yield* readAntigravityPromptBackgroundActivity({
                  sessionId,
                  agentStartedAt,
                  dataDirectory,
                  fileSystem: options.fileSystem,
                  path: options.path,
                });
                if (activity !== undefined) return activity;
              }
              return undefined;
            }),
          hasPendingReply: (sessionId) =>
            Effect.gen(function* () {
              for (const dataDirectory of options.childWorkDirectories ?? []) {
                if (
                  yield* readAntigravityPendingReply({
                    sessionId,
                    dataDirectory,
                    fileSystem: options.fileSystem,
                    path: options.path,
                  })
                )
                  return true;
              }
              return false;
            }),
          toolMayChangeSubagents: antigravityToolMayChangeSubagents,
          subagentsOutlivingPrompt: (input) =>
            Effect.gen(function* () {
              for (const dataDirectory of options.childWorkDirectories ?? []) {
                const atWork = yield* readAntigravityChildrenAtWork({
                  ...input,
                  includeParked: true,
                  dataDirectory,
                  fileSystem: options.fileSystem,
                  path: options.path,
                });
                if (atWork.length > 0) return atWork;
              }
              return [];
            }),
          readSubagentTranscript: (input) =>
            Effect.gen(function* () {
              for (const dataDirectory of options.childWorkDirectories ?? []) {
                const transcript = yield* readAntigravitySubagentTranscript({
                  ...input,
                  launchCache,
                  dataDirectory,
                  fileSystem: options.fileSystem,
                  path: options.path,
                });
                if (transcript.entries.length > 0 || transcript.model !== undefined)
                  return transcript;
              }
              return { entries: [] };
            }),
          subagentImages: (input) =>
            Effect.gen(function* () {
              if (input.nativeType !== ANTIGRAVITY_IMAGE_GENERATOR_TYPE) return [];
              for (const dataDirectory of options.childWorkDirectories ?? []) {
                const images = yield* readAntigravityChildImages({
                  ...input,
                  dataDirectory,
                  fileSystem: options.fileSystem,
                  path: options.path,
                });
                if (images.length > 0) return images;
              }
              return [];
            }),
        }),
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
    isBackgroundCommand: isAntigravityOpenCommand,
    wakeOnBackgroundCommandEnd: true,
    // Older agy can lose the final update for a command after end_turn.
    postSettleCommandTimeout: "30 minutes",
    foregroundStdinCommand: (tool) =>
      antigravityCommandOutlivesPrompt(tool) ? tool.command : undefined,
    // A pending `schedule` timer keeps the agent process without holding the run open. What the
    // agent writes while a task is open is not shown, so a repeating schedule is not one.
    extractBackgroundTaskId: (toolCall) =>
      isAntigravityTimerTool(toolCall) ? toolCall.toolCallId : undefined,
    isPersistentBackgroundTool: isAntigravityScheduleTool,
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    // `agy acp` 1.5.15+ keeps `session/prompt` open while non-daemon background tasks or subagents run.
    promptHoldsBackgroundWork: antigravityKeepsPromptOpenForBackgroundWork,
    todoListUpdatesAreSnapshots: true,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: ({ runtime, modelSelection }) =>
      Effect.gen(function* () {
        const defaultModel = yield* options.defaultModel;
        return yield* applyAntigravityAcpModelSelection({
          runtime,
          model:
            modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
          defaultModel,
          mapError: (cause) => cause,
        });
      }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          allowedRoots: antigravityClientFileRoots(cwd),
          request,
        }),
    },
    approvalOptions: antigravityApprovalOptions,
    approvalPrompt: antigravityApprovalPrompt,
    promptFailure: antigravityPromptFailure,
    promptStopFailure: (input) => Effect.succeed(antigravityPromptStopFailure(input)),
    // A rejected thinking signature or an over-budget image history is resent on every request.
    invalidatesSession: (failure) =>
      failure.code === "INVALID_THINKING_SIGNATURE" ||
      failure.code === ANTIGRAVITY_MEDIA_LIMIT_CODE,
    makePromptOutcomeWatcher: () => {
      const watch = makeAntigravityNativeTurnWatcher({
        dataDirectories: options.childWorkDirectories ?? [],
        fileSystem: options.fileSystem,
        path: options.path,
      });
      return (sessionId) =>
        Effect.gen(function* () {
          const readOutcome = yield* watch(sessionId);
          return (result, retired = false) =>
            Effect.gen(function* () {
              if (result.stopReason !== "end_turn" && result.stopReason !== "refusal")
                return undefined;
              const step = yield* readOutcome(retired);
              if (step === undefined || step === "completed") return step;
              if (step === "blank")
                return makeProviderFailure({
                  class: "provider_error",
                  code: "EMPTY_RESPONSE",
                  retryable: true,
                  message: "Antigravity ended this turn without an answer. Try again.",
                });
              return antigravityPromptStopFailure({
                stopReason: "error",
                error: { code: -32603, message: step.message },
                reachedModel: step.reachedModel,
                replyText: undefined,
                now: yield* DateTime.now,
              });
            });
        });
    },
    watchProviderRetries: (sessionId) =>
      Effect.map(watchRetries(sessionId), (read) =>
        Effect.gen(function* () {
          const retry = yield* read;
          return retry === undefined
            ? undefined
            : {
                attempt: retry.attempt,
                failure: antigravityRetryFailure(retry.detail, yield* DateTime.now),
              };
        }),
      ),
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    // ask_question sends a generic form message and puts each question in its field title.
    useElicitationFieldTitleAsQuestion: true,
    normalizeToolCall: normalizeAntigravityToolCall,
    planFile: antigravityPlanFile,
    trackAgentStoppedTools: makeAntigravityStoppedTools,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    reportsPerTurnPromptUsage: true,
    normalizePromptUsage: normalizeAntigravityPromptUsage,
    requiresSignIn: isAntigravitySignInRequiredError,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    crypto: yield* Crypto.Crypto,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
