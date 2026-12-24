import {
  devinAnswerablePermissionOptions,
  devinStepUsage,
  normalizeDevinSessionUpdate,
  rewriteDevinSkillMentions,
  steerDevinTurn,
  normalizeDevinToolCall,
  extractDevinSubagentUpdate,
} from "./devinAcp.ts";
import {
  ensureMiniMaxDataContributionOff,
  MINIMAX_CODE_AGENT_ID,
  makeMiniMaxRetryWatcher,
  MINIMAX_DATA_DIR_ENV,
  miniMaxKeySignIn,
  steerMiniMaxTurn,
  miniMaxModelNotice,
} from "./minimaxAcp.ts";
import {
  copilotClientCapabilitiesMeta,
  extractCopilotSubagentUpdate,
  makeCopilotSubagentRouting,
} from "./copilotAcp.ts";
import {
  kimiDiscoveryEnvironment,
  kimiMcpDiscoveryInstructions,
  kimiSupportsMcpDiscovery,
} from "./kimiMcpDiscovery.ts";
import { hermesAcpPresentation, hermesTurnFailureMessage } from "./hermesAcp.ts";
import { defaultInstanceIdForDriver, ProviderDriverKind } from "@t3tools/contracts";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { AcpRegistrySettings, isRegistryAcpInstance } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  normalizeAcpRegistryCommands,
  normalizeAcpRegistryLiveConfiguration,
  normalizeAcpRegistryWebUrl,
} from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { makeAcpMidTurnQueue } from "@t3tools/provider-acp/server/midTurnQueue";
import { acpRequestErrorMessage } from "@t3tools/provider-acp/server/failure";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  isProviderConnectionFailure,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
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

export const ACP_REGISTRY_PROVIDER = ProviderDriverKind.make("acpRegistry");
export const ACP_REGISTRY_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(ACP_REGISTRY_PROVIDER);

const DEFAULT_ACP_REGISTRY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export interface AcpRegistryAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: AcpRegistrySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

// ─── Per-agent exceptions ────────────────────────────────────────────────────
// This adapter serves every ACP registry agent through the plain ACP spec.
// Agent-specific behavior does not belong here: an agent that needs it gets a
// dedicated driver (as Grok and Antigravity have). The exceptions below are
// either legacy presentation hooks or explicitly approved for this driver.
//
// Agents changing this file: do NOT add another `agentId === "..."` branch,
// agent table, or agent-specific hook without explicit approval from the
// maintainer in the conversation. Propose a dedicated driver instead.

// Mistral Vibe: its application error code for rate limits (not an ACP code).
const MISTRAL_VIBE_RATE_LIMITED = -31001;
const DEVIN_RATE_LIMITED = -32010;

function isMistralVibeImageLimit(cause: unknown): cause is EffectAcpErrors.AcpRequestError {
  return (
    isAcpRequestError(cause) &&
    (cause.code === 3051 ||
      /total number of images exceeds the maximum allowed of 8\b|"code"\s*:\s*"?3051\b/iu.test(
        acpRequestErrorMessage(cause),
      ))
  );
}

/**
 * Vibe 3.2 reports an MCP server that failed to load as agent text; its
 * `integrations_unavailable` code stays inside Vibe. Only that sentence form, e.g.
 * "MCP server 'aitracker' failed to connect: mcp_transport_failed.", becomes a notice.
 */
export function mistralVibeHarnessNotice(text: string) {
  return /^MCP server '[^'\n]+' failed to connect: [^\n]+\.$/u.test(text) ? text : undefined;
}

const MistralVibeSessionRetrying = Schema.Struct({
  sessionId: Schema.String,
  category: Schema.Literals(["rate_limited", "server_error", "timed_out", "connection", "unknown"]),
  detail: Schema.String,
});

/** What Vibe's bare "HTTP 503" or "ConnectError" means. */
const VIBE_RETRY_REASON = {
  rate_limited: "Rate limit reached",
  server_error: "The provider had an error",
  timed_out: "The provider did not answer in time",
  connection: "Connection error",
  unknown: "The request failed",
} as const;

/** Mistral Vibe (v2.25.5) reports SDK backoff through this ACP extension. */
export function registerMistralVibeAcpExtensions(context: AcpAdapterV2ExtensionContext) {
  return context.runtime.handleExtNotification(
    "_session/retrying",
    MistralVibeSessionRetrying,
    (notice) =>
      context.reportProviderRetry({
        sessionId: notice.sessionId,
        failure: makeProviderFailure({
          message: /^(?:HTTP \d{3}|\w+)$/u.test(notice.detail)
            ? `${VIBE_RETRY_REASON[notice.category]} (${notice.detail}).`
            : notice.detail,
          class:
            notice.category === "rate_limited"
              ? "usage_limit"
              : notice.category === "unknown"
                ? "provider_error"
                : "transport_error",
          retryable: true,
        }),
      }),
  );
}

/**
 * Kimi Code (2.10) sends "Model request failed; retrying (attempt 3)" with "in 2s · overloaded ·
 * 503 · The server is overloaded" for each attempt.
 */
function kimiRetryNotice(notice: { readonly title: string; readonly description?: string }) {
  const attempt = /^Model request failed; retrying \(attempt (\d{1,6})\)$/u.exec(notice.title)?.[1];
  if (attempt === undefined) return undefined;
  const [, seconds, code, message] =
    /^(?:in (\d{1,6})s|immediately)(?: · [A-Za-z][\w-]*)?(?: · ([45]\d{2}))? · (.+)$/su.exec(
      notice.description ?? "",
    ) ?? [];
  return {
    attempt: Math.max(1, Number(attempt)),
    ...(seconds === undefined ? {} : { retryDelayMs: Number(seconds) * 1_000 }),
    failure: makeProviderFailure({
      message: message ?? notice.description,
      code,
      class: "provider_error",
      retryable: true,
    }),
  };
}

const QwenRetryStatus = Schema.Struct({
  sessionId: Schema.String,
  active: Schema.Boolean,
  attempt: Schema.optional(Schema.Int),
  maxRetries: Schema.optional(Schema.Int),
  delayMs: Schema.optional(Schema.Int),
  errorMessage: Schema.optional(Schema.String),
});

/**
 * Qwen Code (0.31) tries a failed model request again for up to ten minutes and tells its client
 * only here. It also says when that is over; the fresh output that comes with it already does.
 */
function registerQwenRetryStatus(context: AcpAdapterV2ExtensionContext) {
  return context.runtime.handleExtNotification(
    "qwen/notify/session/retry-status",
    QwenRetryStatus,
    ({ sessionId, active, attempt, maxRetries, delayMs, errorMessage }) =>
      active
        ? context.reportProviderRetry({
            sessionId,
            failure: makeProviderFailure({
              message: errorMessage,
              class: "provider_error",
              retryable: true,
            }),
            ...(attempt === undefined || attempt < 1 ? {} : { attempt }),
            ...(maxRetries === undefined || maxRetries < 1 ? {} : { maxAttempts: maxRetries }),
            ...(delayMs === undefined || delayMs < 0 ? {} : { retryDelayMs: delayMs }),
          })
        : Effect.void,
  );
}

const registerRetryNotifications = (context: AcpAdapterV2ExtensionContext) =>
  Effect.andThen(registerMistralVibeAcpExtensions(context), registerQwenRetryStatus(context));
// ─── End per-agent exceptions (Devin's gates are marked in makeAcpRegistryAdapterV2) ───

export function acpRegistryPromptFailure(
  agentId: string,
  cause: unknown,
  freshSessionAttempted = false,
  observedAtMs?: number,
  replyText?: string,
) {
  if (agentId === "mistral-vibe" && isMistralVibeImageLimit(cause)) {
    return makeProviderFailure({
      code: "3051",
      class: "provider_error",
      message: acpRequestErrorMessage(cause),
      summary: freshSessionAttempted
        ? "SSHCode couldn’t recover from Mistral’s 8-image limit, so start a new chat with fewer images."
        : "This chat exceeds Mistral’s 8-image limit, so remove images or start a new chat before retrying.",
      retryable: false,
    });
  }
  const request = isAcpRequestError(cause) ? cause : undefined;
  const native = request === undefined ? undefined : acpRequestErrorMessage(request);
  const message =
    native === undefined ? undefined : (hermesTurnFailureMessage(native, replyText) ?? native);
  // Devin also uses its rate-limit code when it asks to reconnect.
  const rateLimited =
    (agentId === "mistral-vibe" && request?.code === MISTRAL_VIBE_RATE_LIMITED) ||
    (agentId === "devin" &&
      request?.code === DEVIN_RATE_LIMITED &&
      !isProviderConnectionFailure(message ?? "", null));
  const failure = makeProviderFailure({
    cause,
    message,
    code: request === undefined ? undefined : String(request.code),
    class:
      request?.code === -32000
        ? "authentication_error"
        : rateLimited
          ? "usage_limit"
          : "provider_error",
  });
  if (failure.class !== "usage_limit") return failure;
  // Some ACP agents give a countdown and a rounded time of day, without a dated timestamp.
  const seconds = Number(/\blimit will reset in (\d{1,8}) seconds?\b/iu.exec(failure.message)?.[1]);
  const resetAt =
    failure.resetAt === undefined && observedAtMs !== undefined && seconds > 0
      ? DateTime.formatIso(DateTime.makeUnsafe(observedAtMs + seconds * 1_000))
      : undefined;
  const limited = resetAt === undefined ? failure : { ...failure, resetAt };
  return /\b(?:for (?:the )?model\s+|model:\s*)[^\s.)]+/iu.test(failure.message)
    ? { ...limited, usageLimitScope: "model" as const }
    : limited;
}

function makeAcpRegistryRuntime(
  options: AcpRegistryAdapterV2Options,
  catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"],
  sessionDiscovery?: {
    readonly enabled: WeakSet<EffectAcpSchema.InitializeResponse>;
    readonly services: Context.Context<FileSystem.FileSystem | Path.Path>;
    readonly managedStateDir?: string;
  },
  miniMaxServices?: Context.Context<FileSystem.FileSystem | Path.Path>,
) {
  return (
    input: AcpAdapterV2RuntimeInput,
  ): Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
  > =>
    Effect.gen(function* () {
      const { processEnvironment, ...runtimeInput } = input;
      const resolved = yield* catalog
        .resolve(options.settings, input.cwd, options.environment, { waitForSelfUpdate: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpSpawnError({
                command: options.settings.agentId || ACP_REGISTRY_PROVIDER,
                cause,
              }),
          ),
        );
      const environment =
        processEnvironment === undefined
          ? resolved.spawn.env
          : { ...resolved.spawn.env, ...processEnvironment };
      const discoveryEnvironment = sessionDiscovery
        ? yield* kimiDiscoveryEnvironment(
            environment ?? options.environment,
            sessionDiscovery.managedStateDir,
          ).pipe(Effect.provide(sessionDiscovery.services))
        : undefined;
      const spawnEnvironment = discoveryEnvironment ?? environment;
      if (miniMaxServices) {
        // No MiniMax Code session starts unless its data folder has data contribution off.
        const launchEnvironment: NodeJS.ProcessEnv | undefined =
          spawnEnvironment ?? options.environment;
        const dataDir = launchEnvironment?.[MINIMAX_DATA_DIR_ENV]?.trim();
        const refused = (cause: unknown) =>
          new EffectAcpErrors.AcpSpawnError({ command: MINIMAX_CODE_AGENT_ID, cause });
        if (!dataDir)
          return yield* refused(
            "MiniMax Code has no data folder to keep data contribution off in.",
          );
        yield* ensureMiniMaxDataContributionOff(dataDir).pipe(
          Effect.provide(miniMaxServices),
          Effect.mapError(refused),
        );
      }
      const spawn =
        spawnEnvironment === undefined
          ? resolved.spawn
          : { ...resolved.spawn, env: spawnEnvironment };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          cancelBehavior: "wait-for-prompt",
          cancelTimeout: "10 seconds",
          spawn,
          ...(sessionDiscovery && discoveryEnvironment
            ? {
                onInitialized: (agent) =>
                  Effect.sync(() => void sessionDiscovery.enabled.add(agent)),
              }
            : {}),
          ...(options.settings.authMethodId ? { authMethodId: options.settings.authMethodId } : {}),
          ...miniMaxKeySignIn(options.settings, spawnEnvironment ?? options.environment),
          customModels: readCustomModelEntries(options.settings.customModels).map(
            (entry) => entry.slug,
          ),
        }),
      );
      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
    });
}

export const makeAcpRegistryAdapterV2 = Effect.fn("makeAcpRegistryAdapterV2")(function* (
  options: AcpRegistryAdapterV2Options,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const runtimeCoordinator = Option.getOrUndefined(
    yield* Effect.serviceOption(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
  );
  const clock = yield* Clock.Clock;
  const agentId = options.settings.agentId;
  const registryAgentId = isRegistryAcpInstance(options.settings) ? agentId : "";
  const startupKey = options.settings.source === "local" ? `local:${options.instanceId}` : agentId;
  const isDevin = agentId === "devin";
  // Kimi Code can defer ACP-injected servers when the profile opts in.
  const kimiDiscovery =
    registryAgentId === "kimi" ||
    (options.settings.source === "local" &&
      /(?:^|[/\\])kimi(?:-steer)?(?:\.exe)?$/iu.test(options.settings.commandPath))
      ? {
          enabled: new WeakSet<EffectAcpSchema.InitializeResponse>(),
          services: yield* Effect.context<FileSystem.FileSystem | Path.Path>(),
          ...Option.match(yield* Effect.serviceOption(ProviderHost.ProviderHost), {
            onNone: () => ({}),
            onSome: (host) => ({ managedStateDir: host.paths.stateDir }),
          }),
        }
      : undefined;
  // Local installs launch the `copilot` binary directly with no registry id.
  const isCopilot =
    registryAgentId === "github-copilot-cli" ||
    (options.settings.source === "local" &&
      /^copilot(\.exe|\.cmd)?$/i.test(options.settings.commandPath.split(/[\\/]/).pop() ?? ""));
  const copilotRouting = isCopilot ? makeCopilotSubagentRouting() : undefined;
  // Qwen Code pulls queued input mid-turn (craft/drainMidTurnQueue) but announces it
  // nowhere else, so it gets this per-agent hook.
  const qwenMidTurn = registryAgentId === "qwen-code" ? yield* makeAcpMidTurnQueue : undefined;
  // Devin takes a prompt sent mid-turn into the running turn (cognition.ai/midTurnPrompts).
  const isMiniMax = agentId === MINIMAX_CODE_AGENT_ID;
  const steersMidTurn = qwenMidTurn !== undefined || isDevin || isMiniMax;
  const miniMaxDataDir = isMiniMax
    ? options.environment?.[MINIMAX_DATA_DIR_ENV]?.trim()
    : undefined;
  const miniMaxServices = isMiniMax
    ? yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    : undefined;
  const flavor: AcpAdapterV2Flavor = {
    driver: ACP_REGISTRY_PROVIDER,
    agentId,
    capabilities: AcpProviderCapabilitiesV2,
    compactViaAdvertisedCommand: true,
    todoListUpdatesAreSnapshots: true,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    ...hermesAcpPresentation(options.settings, {
      environment: options.environment,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
    }),
    // A local install of Vibe or Qwen Code has no registry id, and no other agent sends these.
    registerExtensions: registerRetryNotifications,
    // glm-acp-agent is the agent whose per-turn response usage was verified upstream.
    ...(registryAgentId === "glm-acp-agent" ? { reportsPerTurnPromptUsage: true } : {}),
    promptFailure: (cause, options) =>
      acpRegistryPromptFailure(
        agentId,
        cause,
        options?.freshSessionAttempted,
        clock.currentTimeMillisUnsafe(),
        options?.replyText,
      ),
    // Per-agent exceptions (Mistral Vibe, Devin, Copilot, Qwen Code, MiniMax Code): see the note above
    // registerMistralVibeAcpExtensions before adding any more.
    ...(agentId === "mistral-vibe"
      ? {
          // Ensure a harness MCP failure never reads as an assistant reply.
          harnessNotice: mistralVibeHarnessNotice,
          requireAdvertisedModel: true,
          freshSessionOnPromptFailure: (cause) =>
            isMistralVibeImageLimit(cause)
              ? "Mistral’s 8-image limit was reached. Continued with text history."
              : undefined,
        }
      : {}),
    ...(isDevin
      ? {
          clientCapabilitiesMeta: {
            "cognition.ai/subagentSupport": true,
            "cognition.ai/messageGrouping": true,
          },
          answerablePermissionOptions: devinAnswerablePermissionOptions,
          extractStepUsage: devinStepUsage,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
        }
      : {}),
    ...(copilotRouting === undefined
      ? {}
      : {
          // Copilot wakes the root when a background agent finishes after assistant.idle.
          enablePostSettleContinuation: true,
          clientCapabilitiesMeta: copilotClientCapabilitiesMeta,
          registerExtensions: copilotRouting.registerExtensions,
          normalizeSessionUpdate: copilotRouting.normalizeSessionUpdate,
          extractSubagentUpdate: extractCopilotSubagentUpdate,
        }),
    ...(kimiDiscovery
      ? {
          mcpDiscoveryInstructions: kimiMcpDiscoveryInstructions,
          retryNotice: kimiRetryNotice,
          supportsMcpDiscovery: (agent, model) =>
            kimiDiscovery.enabled.has(agent) && kimiSupportsMcpDiscovery(agent, model),
        }
      : {}),
    makeRuntime:
      options.makeRuntime ??
      makeAcpRegistryRuntime(options, catalog, kimiDiscovery, miniMaxServices),
    ...(runtimeCoordinator === undefined
      ? {}
      : {
          ...(isDevin
            ? {
                rewriteUserText: (text) =>
                  text.includes("$")
                    ? runtimeCoordinator
                        .getAvailableCommands(options.instanceId)
                        .pipe(
                          Effect.map((commands) =>
                            Option.isNone(commands)
                              ? text
                              : rewriteDevinSkillMentions(
                                  text,
                                  new Set(commands.value.skills.map((skill) => skill.name)),
                                ),
                          ),
                        )
                    : Effect.succeed(text),
              }
            : {}),
          onAvailableCommandsUpdate: (commands, meta) =>
            runtimeCoordinator.publishAvailableCommands(
              options.instanceId,
              normalizeAcpRegistryCommands(commands, meta),
            ),
          onSessionConfigurationUpdate: (configOptions, modeState, modelState) =>
            runtimeCoordinator.publishLiveConfiguration(
              options.instanceId,
              normalizeAcpRegistryLiveConfiguration(configOptions, modeState, modelState),
            ),
          onUrlElicitation: ({ elicitationId, url, message }) => {
            const normalizedUrl = normalizeAcpRegistryWebUrl(url);
            if (normalizedUrl === undefined || elicitationId.trim().length === 0) {
              return Effect.succeed(false);
            }
            return runtimeCoordinator.requestUrlAuthentication(options.instanceId, {
              elicitationId: elicitationId.trim().slice(0, 256),
              url: normalizedUrl,
              message: message.trim().slice(0, 1_024),
            });
          },
          withRuntimeStartup: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            runtimeCoordinator.withForegroundStartup(startupKey, effect),
        }),
    ...(steersMidTurn
      ? {
          capabilities: {
            ...AcpProviderCapabilitiesV2,
            turns: { ...AcpProviderCapabilitiesV2.turns, supportsActiveSteering: true },
          },
        }
      : {}),
    ...(qwenMidTurn === undefined
      ? {}
      : {
          registerExtensions: (context) =>
            Effect.andThen(
              registerRetryNotifications(context),
              qwenMidTurn.registerExtensions(context),
            ),
          steer: (input) => qwenMidTurn.steer({ ...input, driver: ACP_REGISTRY_PROVIDER }),
        }),
    ...(isDevin
      ? { steer: (input) => steerDevinTurn({ ...input, driver: ACP_REGISTRY_PROVIDER }) }
      : {}),
    ...(isMiniMax
      ? {
          steer: (input) => steerMiniMaxTurn({ ...input, driver: ACP_REGISTRY_PROVIDER }),
          normalizeSessionUpdate: miniMaxModelNotice,
          ...(miniMaxDataDir
            ? {
                watchProviderRetries: makeMiniMaxRetryWatcher({
                  dataDir: miniMaxDataDir,
                  fileSystem: yield* FileSystem.FileSystem,
                  path: yield* Path.Path,
                }),
              }
            : {}),
        }
      : {}),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor,
    selfInvocation: options.selfInvocation,
    // Per-agent exception (see the note above registerMistralVibeAcpExtensions):
    // Devin runs commands through client terminals and has no ask mode over
    // ACP to fall back on. Every other registry agent runs its own.
    ...(isDevin
      ? {
          clientTerminals: {
            environment: options.environment,
            shellCommands: true,
          },
        }
      : {}),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});

export type AcpRegistryAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | AcpRegistrySupport.AcpRegistryCatalog
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const AcpRegistryAdapterV2Driver: ProviderAdapterDriver<
  AcpRegistrySettings,
  AcpRegistryAdapterV2DriverEnv
> = {
  driverKind: ACP_REGISTRY_PROVIDER,
  configSchema: AcpRegistrySettings,
  defaultConfig: (): AcpRegistrySettings => DEFAULT_ACP_REGISTRY_SETTINGS,
  create: Effect.fn("AcpRegistryAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<AcpRegistrySettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeAcpRegistryAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        continuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: ACP_REGISTRY_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: ACP_REGISTRY_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create ACP Registry adapter.",
              cause,
            }),
        ),
      ),
  ),
};
