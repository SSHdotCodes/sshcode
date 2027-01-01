import {
  devinAnswerablePermissionOptions,
  devinPermissionDisposition,
  devinPlanFile,
  devinStepUsage,
  extractDevinPlanReview,
  extractDevinSubagentUpdate,
  isDevinBackgroundCommand,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  rewriteDevinSkillMentions,
  steerDevinTurn,
} from "./devinAcp.ts";
import {
  ensureMiniMaxDataContributionOff,
  extractMiniMaxSubagentUpdate,
  isUnfinishedMiniMaxCall,
  MINIMAX_CODE_AGENT_ID,
  makeMiniMaxRetryWatcher,
  MINIMAX_DATA_DIR_ENV,
  miniMaxKeySignIn,
  steerMiniMaxTurn,
  makeMiniMaxUpdates,
  miniMaxModelNotice,
  miniMaxTurnFailureMessage,
  normalizeMiniMaxToolCall,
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
  withKimiToolsWait,
} from "./kimiMcpDiscovery.ts";
import {
  extractKimiPlanReview,
  extractKimiSubagentUpdate,
  isUnfinishedKimiAgentCall,
  kimiBackgroundWork,
  kimiCompactionReport,
  kimiToolInput,
  normalizeKimiToolCall,
  registerKimiTurns,
  waitForKimiTurn,
} from "./kimiAcp.ts";
import { discardLostHermesTurns, hermesAcpPresentation, hermesTurnFailure } from "./hermesAcp.ts";
import { makeQwenBackgroundWork, qwenSessionRoot } from "./qwenAcp.ts";
import { holdPromptForQwenGoal } from "./qwenGoal.ts";
import { registerVibeTurns, vibeOwnTurns } from "./vibeTurns.ts";
import { defaultInstanceIdForDriver, ProviderDriverKind } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { readCustomModelEntries } from "@t3tools/shared/model";
import {
  AcpRegistrySettings,
  isHermesAcpInstance,
  isKimiRegistryAgent,
  isRegistryAcpInstance,
} from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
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
import { mcpFailureNotice } from "@t3tools/provider-core/server/mcpFailureNotice";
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
  acpCompactionCommand,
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

function mistralVibeImageLimit(cause: EffectAcpErrors.AcpRequestError) {
  // In an API response 3051 also covers sampling errors, long prompts and
  // models without vision. Only a count refusal calls for a new session.
  const message = acpRequestErrorMessage(cause);
  const count = /\btotal number of images exceeds the maximum allowed of ([1-9]\d{0,8})\b/iu.exec(
    message,
  )?.[1];
  if (count) return count;
  // Keep the original fallback for a bare ACP 3051 with no explanation.
  return cause.code === 3051 &&
    /^(?:request rejected|bad request|invalid request|internal error)[.!]?$/iu.test(message.trim())
    ? "8"
    : undefined;
}

const VIBE_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const VibeUsageLimit = Schema.Struct({
  reason: Schema.Literal("usage_limit"),
  resetAt: Schema.optional(Schema.String),
});
const decodeVibeUsageLimit = Schema.decodeUnknownOption(VibeUsageLimit);

/**
 * Vibe (3.2.8) says which allowance ran out and when it resets: a date in `data`, or a sentence
 * of Mistral's billing such as "You've used your weekly included Vibe usage · resets Mon 09:00
 * UTC. …". The same code covers what no wait fixes: a spending limit, a payment or the plan.
 */
function mistralVibeUsageLimit(cause: EffectAcpErrors.AcpRequestError, now: number | undefined) {
  const limit = Option.getOrUndefined(decodeVibeUsageLimit(cause.data));
  if (cause.code !== MISTRAL_VIBE_RATE_LIMITED || limit === undefined) return undefined;
  const message = cause.errorMessage;
  if (
    /\b(?:spending limit|payment failure|out of credits|(?:included )?API (?:budget|usage))\b/iu.test(
      message,
    )
  )
    return { class: "billing_error" as const };
  if (/\b(?:needs? a (?:plan|subscription)|is inactive)\b/iu.test(message))
    return { class: "subscription_error" as const };
  const [, weekday, hour, minute] =
    /\bresets (?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat) )?(\d{1,2}):(\d{2}) UTC\b/u.exec(message) ?? [];
  let resetAt = limit.resetAt;
  if (resetAt === undefined && hour !== undefined && now !== undefined) {
    const reset = DateTime.setPartsUtc(DateTime.makeUnsafe(now), {
      ...(weekday === undefined ? {} : { weekDay: VIBE_WEEKDAYS.indexOf(weekday) }),
      hour: Number(hour),
      minute: Number(minute),
      second: 0,
      millisecond: 0,
    });
    const next =
      DateTime.toEpochMillis(reset) > now
        ? reset
        : DateTime.add(reset, { days: weekday === undefined ? 1 : 7 });
    resetAt = DateTime.formatIso(next);
  }
  // Mistral's own words say more than SSHCode's line for any used-up limit.
  return { class: "usage_limit" as const, summary: message, resetAt: resetAt ?? null };
}

/**
 * Vibe 3.2 reports MCP servers that failed to load as agent text; its
 * `integrations_unavailable` code stays inside Vibe. Only those sentences, e.g.
 * "MCP server 'mytracker' failed to connect: mcp_transport_failed.", become a notice.
 */
export function mistralVibeHarnessNotice(text: string) {
  if (!/^MCP server '[^'\n]+' failed to connect: [^\n]+\.$/u.test(text)) return undefined;
  const failed = text.matchAll(
    /MCP server '([^'\n]+)' failed to connect: (.+?)\.(?= MCP server '|$)/gu,
  );
  return Array.from(failed, ([, name, error]) => mcpFailureNotice({ name: name!, error })).join(
    " ",
  );
}

const VibeCompaction = Schema.Struct({ checkpoint_kind: Schema.Literal("compaction") });
const isVibeCompaction = Schema.is(VibeCompaction);
const vibeToolText = (content: EffectAcpSchema.ToolCallUpdate["content"]) => {
  const first = content?.[0];
  return first?.type === "content" && first.content.type === "text"
    ? first.content.text
    : undefined;
};

/**
 * Vibe (3.2) shows a compaction as a tool call, and one that `/compact` asked for as a second one
 * besides. Only that second one ends, with the summary; the first of a `/compact` stays open.
 */
export const mistralVibeCompactionReport: NonNullable<AcpAdapterV2Flavor["compactionReport"]> = (
  update,
) => {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
    return undefined;
  const { status, title } = update;
  if (isVibeCompaction(update._meta))
    return title === "Context compaction failed" || title === "Context compaction interrupted"
      ? { status: "failed", error: `${title}.` }
      : { status: status === "completed" ? "completed" : "running" };
  if (title === "Compacting conversation history..." && status === "in_progress")
    return { status: "running" };
  if (title === "Compacted conversation history" && status === "completed") {
    const summary = vibeToolText(update.content);
    return { status: "completed", ...(summary === undefined ? {} : { summary }) };
  }
  return title === "Compaction failed" && status === "failed"
    ? {
        status: "failed",
        error: typeof update.rawOutput === "string" ? update.rawOutput : `${title}.`,
      }
    : undefined;
};

const VibeSubagent = Schema.Struct({
  meta: Schema.Struct({
    effect_kind: Schema.Literal("subagent"),
    task: Schema.String,
    agent: Schema.optional(Schema.String),
    response: Schema.optional(Schema.String),
  }),
});
const decodeVibeSubagent = Schema.decodeUnknownOption(VibeSubagent);

/**
 * A subagent Vibe (3.2) starts with `agents.spawn`. The call ends at launch, and Vibe tells only
 * its own model how the subagent ended, so the end of the turn idles it.
 */
const extractVibeSubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  tool,
) => {
  const child = Option.getOrUndefined(decodeVibeSubagent(tool.data))?.meta;
  if (child === undefined) return undefined;
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: child.task,
    title: /^Starting (.+)$/u.exec(tool.title ?? "")?.[1] ?? null,
    model: null,
    ...(child.agent === undefined ? {} : { nativeType: child.agent }),
    status:
      tool.status === "failed"
        ? "failed"
        : tool.status === "completed" && child.response !== undefined
          ? "completed"
          : "running",
    result: child.response ?? null,
  };
};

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
        inStream: true,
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
            inStream: true,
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
  const request = isAcpRequestError(cause) ? cause : undefined;
  const cap = agentId === "mistral-vibe" && request ? mistralVibeImageLimit(request) : undefined;
  if (cap && request) {
    return makeProviderFailure({
      code: "3051",
      class: "provider_error",
      message: acpRequestErrorMessage(request),
      summary: freshSessionAttempted
        ? `SSHCode couldn’t recover from Mistral’s ${cap}-image limit, so start a new chat with fewer images.`
        : `This chat exceeds Mistral’s ${cap}-image limit, so remove images or start a new chat, then try again.`,
      retryable: false,
    });
  }
  const native = request === undefined ? undefined : acpRequestErrorMessage(request);
  const message = native === undefined ? undefined : (miniMaxTurnFailureMessage(native) ?? native);
  // Devin also uses its rate-limit code when it asks to reconnect.
  const rateLimited =
    (agentId === "mistral-vibe" && request?.code === MISTRAL_VIBE_RATE_LIMITED) ||
    (agentId === "devin" &&
      request?.code === DEVIN_RATE_LIMITED &&
      !isProviderConnectionFailure(message ?? "", null));
  const failure =
    native === "admitted_turn_failed" && request
      ? hermesTurnFailure(request, replyText, observedAtMs)
      : makeProviderFailure({
          cause,
          message,
          code: request === undefined ? undefined : String(request.code),
          class:
            request?.code === -32000
              ? "authentication_error"
              : rateLimited
                ? "usage_limit"
                : "provider_error",
          ...(agentId === "mistral-vibe" && request !== undefined
            ? mistralVibeUsageLimit(request, observedAtMs)
            : {}),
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
  qwenSessionRoots?: WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>,
  pathService?: Path.Path,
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
      const spawnEnvironment = sessionDiscovery
        ? withKimiToolsWait(discoveryEnvironment ?? environment ?? options.environment)
        : environment;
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
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      if (sessionDiscovery) return waitForKimiTurn(runtime);
      if (isRegistryAcpInstance(options.settings) && options.settings.agentId === "qwen-code") {
        const held = holdPromptForQwenGoal(runtime);
        const root =
          pathService === undefined
            ? undefined
            : qwenSessionRoot(spawn.env ?? options.environment, pathService);
        if (root !== undefined) qwenSessionRoots?.set(held, root);
        return held;
      }
      return isHermesAcpInstance(options.settings) ? discardLostHermesTurns(runtime) : runtime;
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
    isKimiRegistryAgent(registryAgentId) ||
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
  const isQwen = registryAgentId === "qwen-code";
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const qwenSessionRoots = isQwen
    ? new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>()
    : undefined;
  // Devin and MiniMax Code take text into the running turn.
  const isMiniMax = agentId === MINIMAX_CODE_AGENT_ID;
  const steersMidTurn = isQwen || isDevin || isMiniMax;
  const miniMaxDataDir = isMiniMax
    ? options.environment?.[MINIMAX_DATA_DIR_ENV]?.trim()
    : undefined;
  const miniMaxServices = isMiniMax
    ? yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    : undefined;
  // A resumed session may never repeat its command list, even after a server restart.
  // Save only the compaction choice, including an explicit withdrawal.
  const host = yield* ProviderHost.ProviderHost;
  const crypto = yield* Crypto.Crypto;
  const encodeKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
  const compactionFile = Effect.fnUntraced(function* (sessionId: string) {
    const key = yield* encodeKey([
      options.instanceId,
      options.settings.source,
      agentId,
      options.settings.commandPath,
      sessionId,
      ...options.settings.commandArgs,
    ]);
    const digest = yield* crypto.digest("SHA-256", new TextEncoder().encode(key));
    return pathService.join(
      host.paths.providerStatusCacheDir,
      "acp-compaction",
      Hex.encode(digest),
    );
  });
  const compaction = (commands: ReturnType<typeof normalizeAcpRegistryCommands>) =>
    acpCompactionCommand(
      new Set(commands.slashCommands.map((command) => command.name.toLowerCase())),
    );
  const flavor: AcpAdapterV2Flavor = {
    driver: ACP_REGISTRY_PROVIDER,
    agentId,
    capabilities: AcpProviderCapabilitiesV2,
    compactViaAdvertisedCommand: true,
    knownCompactionCommand: (sessionId) =>
      Effect.gen(function* () {
        const saved = yield* compactionFile(sessionId).pipe(
          Effect.flatMap((file) => fileSystem.readFileString(file)),
          Effect.orElseSucceed(() => undefined),
        );
        if (saved === "compact" || saved === "compress") return saved;
        if (saved === "none" || !runtimeCoordinator) return undefined;
        const commands = yield* runtimeCoordinator.getAvailableCommands(
          options.instanceId,
          sessionId,
        );
        return Option.isSome(commands) ? compaction(commands.value) : undefined;
      }),
    onAvailableCommandsUpdate: (commands, meta, sessionId) =>
      Effect.gen(function* () {
        const normalized = normalizeAcpRegistryCommands(commands, meta);
        if (runtimeCoordinator)
          yield* runtimeCoordinator.publishAvailableCommands(
            options.instanceId,
            normalized,
            sessionId,
          );
        const filePath = yield* compactionFile(sessionId);
        const contents = compaction(normalized) ?? "none";
        if (
          (yield* fileSystem
            .readFileString(filePath)
            .pipe(Effect.orElseSucceed(() => undefined))) === contents
        )
          return;
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          // A session closing right now still keeps its choice.
          Effect.uninterruptible,
        );
      }).pipe(Effect.ignore),
    todoListUpdatesAreSnapshots: true,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    // A local install of Vibe or Qwen Code has no registry id, and no other agent sends these.
    registerExtensions: registerRetryNotifications,
    ...hermesAcpPresentation(options.settings, {
      environment: options.environment,
      fileSystem,
      path: pathService,
    }),
    // Each agent sets its own limit for a model that does not answer, up to many minutes.
    reportsQuietModel: true,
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
          ...vibeOwnTurns,
          registerExtensions: (context) => registerVibeTurns(context, registerRetryNotifications),
          harnessNotice: mistralVibeHarnessNotice,
          compactionReport: mistralVibeCompactionReport,
          extractSubagentUpdate: extractVibeSubagentUpdate,
          subagentsIdleOnTurnCompletion: true,
          requireAdvertisedModel: true,
          freshSessionOnPromptFailure: (cause) => {
            const cap = isAcpRequestError(cause) && mistralVibeImageLimit(cause);
            return cap
              ? `Mistral’s ${cap}-image limit was reached. Continued with text history.`
              : undefined;
          },
        }
      : {}),
    ...(isDevin
      ? {
          enablePostSettleContinuation: true,
          wakeOnDetachedRequest: true,
          clientCapabilitiesMeta: {
            "cognition.ai/subagentSupport": true,
            "cognition.ai/messageGrouping": true,
          },
          answerablePermissionOptions: devinAnswerablePermissionOptions,
          extractPlanReview: extractDevinPlanReview,
          permissionDisposition: devinPermissionDisposition,
          planFile: devinPlanFile,
          isBackgroundCommand: isDevinBackgroundCommand,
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
          wakeOnDetachedRequest: true,
          sendReportedModel: true,
          clientCapabilitiesMeta: copilotClientCapabilitiesMeta,
          registerExtensions: copilotRouting.registerExtensions,
          normalizeSessionUpdate: copilotRouting.normalizeSessionUpdate,
          extractSubagentUpdate: extractCopilotSubagentUpdate,
        }),
    ...(kimiDiscovery
      ? {
          ...kimiBackgroundWork,
          // Kimi prepares the same ACP image blocks on _session/steering as on session/prompt.
          supportsImageSteering: true,
          elicitationQuestionsInMessage: true,
          keepsShellCommands: true,
          normalizeSessionUpdate: kimiToolInput,
          normalizeToolCall: normalizeKimiToolCall,
          extractSubagentUpdate: extractKimiSubagentUpdate,
          omitToolCall: isUnfinishedKimiAgentCall,
          extractPlanReview: extractKimiPlanReview,
          compactionReport: kimiCompactionReport,
          registerExtensions: (context) =>
            Effect.andThen(
              registerRetryNotifications(context),
              registerKimiTurns(context, {
                environment: options.environment,
                fileSystem,
                path: pathService,
              }),
            ),
          mcpDiscoveryInstructions: kimiMcpDiscoveryInstructions,
          retryNotice: kimiRetryNotice,
          supportsMcpDiscovery: (agent, model) =>
            kimiDiscovery.enabled.has(agent) && kimiSupportsMcpDiscovery(agent, model),
        }
      : {}),
    makeRuntime:
      options.makeRuntime ??
      makeAcpRegistryRuntime(
        options,
        catalog,
        kimiDiscovery,
        miniMaxServices,
        qwenSessionRoots,
        pathService,
      ),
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
    ...(isDevin
      ? {
          steer: (input) => steerDevinTurn({ ...input, driver: ACP_REGISTRY_PROVIDER }),
          // A prompt can still be waiting for Devin's next step when its offer returns.
          steerWaitsForNextReply: true,
        }
      : {}),
    ...(isMiniMax
      ? {
          steer: (input) => steerMiniMaxTurn({ ...input, driver: ACP_REGISTRY_PROVIDER }),
          steerWaitsForNextReply: true,
          normalizeSessionUpdate: miniMaxModelNotice,
          makeTurnUpdateNormalizer: makeMiniMaxUpdates,
          normalizeToolCall: normalizeMiniMaxToolCall,
          extractSubagentUpdate: extractMiniMaxSubagentUpdate,
          omitToolCall: isUnfinishedMiniMaxCall,
          elicitationFieldTitleIsQuestion: true,
          subagentsIdleOnTurnCompletion: true,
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
    ...(isQwen
      ? {
          sessionHooks: Effect.map(makeAcpMidTurnQueue, (queue) => {
            const work = makeQwenBackgroundWork({
              fileSystem,
              path: pathService,
              sessionRoot: (runtime) =>
                qwenSessionRoots?.get(runtime) ?? qwenSessionRoot(options.environment, pathService),
            });
            return {
              ...work.flavor,
              registerExtensions: (context: AcpAdapterV2ExtensionContext) =>
                Effect.all(
                  [
                    registerRetryNotifications(context),
                    queue.registerExtensions(context),
                    work.registerExtensions(context),
                  ],
                  { discard: true },
                ),
              steer: queue.steer,
              steerReportsRead: true,
            };
          }),
        }
      : {}),
    selfInvocation: options.selfInvocation,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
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
