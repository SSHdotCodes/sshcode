import * as DateTime from "effect/DateTime";
import { enabledDesktopPlugins } from "@t3tools/shared/harnessDefaults";
import { codexCompaction, CodexCacheRow, withModelCompaction } from "./modelCompaction.ts";
import { configuredCompactLimit, homeInstructions } from "./harnessProfile.ts";
import {
  applyNativeModelDefaults,
  codexNativeEffort,
  resolveNativeModel,
} from "./nativeModelDefaults.ts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Types from "effect/Types";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import type {
  CodexSettings,
  CustomModelSetting,
  ServerProvider,
  ServerProviderState,
  ModelCapabilities,
  ProviderOptionDescriptor,
  ServerProviderModel,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { PREFERRED_DEFAULT_CODEX_MODELS, ServerSettingsError } from "@t3tools/contracts";

import {
  codexModelFamily,
  createModelCapabilities,
  formatCodexModelName,
  RANKED_REASONING_EFFORTS,
  reportedContextWindow,
} from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import {
  buildServerProvider,
  CODEX_SIDE_SLASH_COMMAND,
  COMPACT_SLASH_COMMAND,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import {
  codexRateLimitsFailureMessage,
  codexRateLimitsToLimits,
  type CodexRateLimitSnapshot,
  type CodexResetCreditsSummary,
} from "./codexUsageLimits.ts";
import { agentInstallCommand } from "@t3tools/shared/agentInstallCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { codexSignInCommand } from "./Drivers/CodexHomeLayout.ts";
import packageJson from "../../package.json" with { type: "json" };
import { isProviderVersionTooOld } from "./ModelManifest.ts";
const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const CONFIG_PROBE_TIMEOUT_MS = 3_000;
const VERSION_TIMEOUT_MS = 10_000;

type CodexRateLimitsProbe =
  | {
      readonly snapshot: CodexRateLimitSnapshot;
      readonly rateLimitsByLimitId?:
        | Readonly<Record<string, CodexRateLimitSnapshot>>
        | null
        | undefined;
      readonly resetCredits: CodexResetCreditsSummary | null | undefined;
      /** The ChatGPT workspace the usage belongs to, when the backend names it. */
      readonly accountId?: string | null | undefined;
    }
  | { readonly failure: string };

const CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER = "2 seconds" as const;
const CODEX_CATALOG_REFRESH_POLL = "100 millis" as const;
const CODEX_CLIENT_NAME = "SSHCode";
// Codex's probe does a full handshake plus account, models, and skills requests, which can
// legitimately run past the shared 10s AUTH_PROBE_TIMEOUT_MS on a loaded or slow machine
// (most often reported on Windows). Give Codex its own longer budget instead of raising the
// timeout for every provider.
const CODEX_AUTH_PROBE_TIMEOUT_MS = 20_000;
const CODEX_DISCOVERY_MARGIN_MS = 250;

const CODEX_PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

export interface CodexAppServerProviderSnapshot {
  readonly nativeAutoCompactTokens?: ServerProvider["nativeAutoCompactTokens"];
  readonly desktopPlugins?: ServerProvider["desktopPlugins"];
  readonly account: CodexSchema.V2GetAccountResponse;
  readonly rateLimits?: CodexRateLimitsProbe;
  /** Why Codex could not read its own settings. It then starts no chat until they are fixed. */
  readonly configProblem?: string;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel> | undefined;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const DEFAULT_SERVICE_TIER_ID = "default";

/** Shorter copy for tiers whose catalog description wraps in the traits menu. */
const SERVICE_TIER_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ultrafast: "Even faster, more expensive",
};

function reasoningEffortLabel(reasoningEffort: string): string {
  return (
    REASONING_EFFORT_LABELS[reasoningEffort] ??
    reasoningEffort.charAt(0).toUpperCase() + reasoningEffort.slice(1)
  );
}

function codexAccountAuthLabel(
  account: CodexSchema.V2GetAccountResponse["account"],
  rateLimitPlanType: string | null | undefined,
) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type === "gcp") return "Google Cloud";
  if (account.type !== "chatgpt") return undefined;
  return codexPlanLabel(rateLimitPlanType ?? account.planType);
}

/** Shared with usage-limit sources, which report the same `planType` slugs. */
export function codexPlanLabel(planType: string | null | undefined): string | undefined {
  switch (planType) {
    case "free":
      return "ChatGPT Free Subscription";
    case "go":
      return "ChatGPT Go Subscription";
    case "plus":
      return "ChatGPT Plus Subscription";
    case "pro":
      return "ChatGPT Pro 20x Subscription";
    case "prolite":
      return "ChatGPT Pro 10x Subscription";
    case "promax":
      return "ChatGPT Pro Max Subscription";
    case "team":
      return "ChatGPT Team Subscription";
    case "self_serve_business_prolite":
    case "self_serve_business_usage_based":
    case "business":
      return "ChatGPT Business Subscription";
    case "ent26":
    case "enterprise_cbp_automation":
    case "enterprise_cbp_usage_based":
    case "enterprise":
      return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro":
      return "ChatGPT Edu Subscription";
    case "unknown":
      return "ChatGPT Subscription";
    default:
      return undefined;
  }
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

export function mapCodexModelCapabilities(
  model: CodexSchema.V2ModelListResponse__Model,
): ModelCapabilities {
  const reasoningOptions = model.supportedReasoningEfforts.map(
    ({ reasoningEffort, description }) => ({
      id: reasoningEffort,
      label: reasoningEffortLabel(reasoningEffort),
      ...(description && !RANKED_REASONING_EFFORTS.has(reasoningEffort) ? { description } : {}),
      ...(reasoningEffort === model.defaultReasoningEffort ? { isDefault: true } : {}),
    }),
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const serviceTiers =
    model.serviceTiers && model.serviceTiers.length > 0
      ? model.serviceTiers
      : (model.additionalSpeedTiers ?? []).map((id) => ({
          id,
          name: id === "fast" ? "Fast" : id,
          description: "",
        }));
  const catalogDefaultServiceTier = serviceTiers.some(
    (tier) => tier.id === model.defaultServiceTier,
  )
    ? model.defaultServiceTier
    : null;
  const defaultServiceTier = catalogDefaultServiceTier ?? DEFAULT_SERVICE_TIER_ID;
  const optionDescriptors: ProviderOptionDescriptor[] = [];

  if (reasoningOptions.length > 0) {
    optionDescriptors.push(
      codexNativeEffort({
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: reasoningOptions,
        ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
      }),
    );
  }
  if (serviceTiers.length > 0) {
    optionDescriptors.push({
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        {
          id: DEFAULT_SERVICE_TIER_ID,
          label: "Standard",
          ...(defaultServiceTier === DEFAULT_SERVICE_TIER_ID ? { isDefault: true } : {}),
        },
        ...serviceTiers.map((tier) => {
          const description = SERVICE_TIER_DESCRIPTIONS[tier.id] ?? tier.description;
          return {
            id: tier.id,
            label: tier.name,
            ...(description ? { description } : {}),
            ...(defaultServiceTier === tier.id ? { isDefault: true } : {}),
          };
        }),
      ],
      currentValue: defaultServiceTier,
    });
  }

  return createModelCapabilities({
    optionDescriptors,
    contextWindow: reportedContextWindow(model),
    ...(model.inputModalities?.includes("audio") ? { audioInput: true } : {}),
  });
}

function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data.map((model) => ({
    slug: model.model,
    name: formatCodexModelName(model.displayName),
    isCustom: false,
    ...(model.isDefault ? { isDefault: true } : {}),
    capabilities: mapCodexModelCapabilities(model),
  }));
}

/**
 * Prefer our own default-model ranking when one of the preferred slugs is in
 * the live catalog; otherwise keep whatever Codex itself flagged as default.
 */
export function applyPreferredCodexDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const preferredSlug = PREFERRED_DEFAULT_CODEX_MODELS.flatMap((slug) =>
    models.filter((model) => !model.isCustom && codexModelFamily(model.slug) === slug),
  )[0]?.slug;
  if (!preferredSlug) {
    return models;
  }
  return models.map((model) => {
    if (model.slug === preferredSlug) {
      return model.isDefault ? model : { ...model, isDefault: true };
    }
    if (!model.isDefault) {
      return model;
    }
    const { isDefault: _isDefault, ...rest } = model;
    return rest;
  });
}

/**
 * Codex has no static default capability set, so a bare custom slug borrows
 * the first built-in's descriptors; an entry with its own capabilities keeps
 * them.
 */
function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelSetting>,
): ReadonlyArray<ServerProviderModel> {
  // A custom slug may borrow the menus, never another model's input modalities.
  const descriptors = models.find((model) => model.capabilities)?.capabilities?.optionDescriptors;
  const fallbackCapabilities = descriptors
    ? createModelCapabilities({ optionDescriptors: descriptors })
    : null;
  return providerModelsFromSettings(models, customModels, fallbackCapabilities);
}

/**
 * Codex answers `account/read` and `model/list` with a broken `config.toml` too, but every
 * `thread/start` then fails with these words, which name the file and the line.
 */
function codexConfigProblem(error: CodexErrors.CodexAppServerError): string | undefined {
  return error._tag === "CodexAppServerRequestError" &&
    error.operation === "receive-response" &&
    /\bconfiguration\b/i.test(error.errorMessage)
    ? error.errorMessage.replace(/\s+/g, " ").trim().replace(/\.$/, "")
    : undefined;
}

function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

const requestAllCodexModels = Effect.fn("requestAllCodexModels")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const models: ServerProviderModel[] = [];
  let cursor: string | null | undefined = undefined;

  do {
    const response: CodexSchema.V2ModelListResponse = yield* client.request(
      "model/list",
      cursor ? { cursor } : {},
    );
    models.push(...parseCodexModelListResponse(response));
    cursor = response.nextCursor;
  } while (cursor);

  return models;
});

/** Ask only when sending audio. The active Codex process is authoritative even
 * immediately after a login switch or when a custom model borrows its menus. */
export const codexAcceptsAudio = (
  client: CodexClient.CodexAppServerClient["Service"],
  model: string,
) =>
  requestAllCodexModels(client).pipe(
    Effect.map((models) => resolveNativeModel(models, model)?.capabilities?.audioInput === true),
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed(false)),
  );

const isCacheRow = Schema.is(CodexCacheRow);
const decodeCodexModelsCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      fetched_at: Schema.String,
      // A malformed neighbor must not discard a valid refresh stamp or
      // the limits of other models. Validate rows once, after the poll.
      models: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
);

/** Keep the window limits from the same refresh. Never wait on a second file read. */
const readCodexModelsCache = Effect.fn("readCodexModelsCache")(function* (codexHome: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem
    .readFileString(path.join(codexHome, "models_cache.json"))
    .pipe(Effect.option);
  return Option.getOrUndefined(Option.flatMap(text, decodeCodexModelsCache));
});

const withCodexDiscoveryDeadline = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  deadlineMs: number,
  timeoutMs = Infinity,
) {
  const remainingMs = Math.min(timeoutMs, deadlineMs - DateTime.toEpochMillis(yield* DateTime.now));
  if (remainingMs <= 0) return undefined;
  return yield* effect.pipe(
    Effect.timeoutOption(Duration.millis(remainingMs)),
    Effect.map(Option.getOrUndefined),
  );
});

/**
 * Lists the ChatGPT model catalog as fetched for SSHCode.
 *
 * `model/list` serves `CODEX_HOME/models_cache.json` while it is under five
 * minutes old. Every Codex client on the machine shares that file, and the
 * backend tailors the catalog to each client's originator: the plain CLI does
 * not get Sol Ultrafast. So the first answer can be another client's catalog.
 * App-server refreshes the catalog online at startup, so wait until a write
 * newer than this process's spawn lands, then list again. If no refresh
 * lands in time, keep the first answer. Another client writing in the same
 * few hundred milliseconds can still win; the next probe corrects it.
 */
const requestCodexChatGptModels = Effect.fn("requestCodexChatGptModels")(function* (input: {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly codexHome: string;
  readonly spawnedAtMs: number;
  readonly deadlineMs: number;
}) {
  const models = yield* withCodexDiscoveryDeadline(
    requestAllCodexModels(input.client),
    input.deadlineMs,
  );
  if (models === undefined) return undefined;
  const refreshed = yield* withCodexDiscoveryDeadline(
    readCodexModelsCache(input.codexHome).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CODEX_CATALOG_REFRESH_POLL),
        until: (cache) =>
          cache !== undefined &&
          DateTime.make(cache.fetched_at).pipe(
            Option.exists((at) => DateTime.toEpochMillis(at) >= input.spawnedAtMs),
          ),
      }),
    ),
    input.deadlineMs,
    3_000,
  );
  if (refreshed === undefined) {
    yield* Effect.logWarning(
      "Codex did not refresh its model catalog in time; using the cached catalog.",
    );
    return { models, limits: undefined };
  }
  return {
    models:
      (yield* withCodexDiscoveryDeadline(requestAllCodexModels(input.client), input.deadlineMs)) ??
      models,
    limits: new Map(refreshed.models?.filter(isCacheRow).map((row) => [row.slug, row] as const)),
  };
});

/**
 * Environment for every `codex app-server` SSHCode spawns.
 *
 * Codex sends its client name as the `originator` header, and the backend
 * tailors the model catalog to it. App-server starts its catalog refresh
 * before `initialize` names the client, so that first fetch goes out as the
 * plain CLI, misses tiers like Sol Ultrafast, and overwrites the shared
 * `models_cache.json`. Naming the originator at spawn closes that race.
 * A value the user already set wins.
 */
export const codexAppServerEnvironment = (
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv => ({
  CODEX_INTERNAL_ORIGINATOR_OVERRIDE: CODEX_CLIENT_NAME,
  ...environment,
});

export function buildCodexInitializeParams(): CodexSchema.V1InitializeParams {
  return {
    clientInfo: {
      name: CODEX_CLIENT_NAME,
      title: CODEX_CLIENT_NAME,
      version: packageJson.version,
    },
    capabilities: {
      experimentalApi: true,
    },
  };
}

/**
 * Spawns a short-lived `codex app-server`, runs the initialize handshake, and
 * hands the caller a connected client. Scoped: the process is killed when
 * the caller's scope closes. Shared by the status probe, the skills probe,
 * and account-level requests such as reset-credit redemption.
 */
export const withCodexAppServerClient = Effect.fn("withCodexAppServerClient")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}) {
  // `~` is not shell-expanded when env vars are set via `child_process.spawn`,
  // so `CODEX_HOME=~/.codex_work` would reach codex verbatim and trip
  // "CODEX_HOME points to '~/.codex_work', but that path does not exist".
  // Expand here for parity with `CodexTextGeneration`.
  const resolvedHomePath = input.homePath
    ? expandHomePath(input.homePath, yield* HostProcess.HomeDirectory)
    : undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = {
    ...codexAppServerEnvironment(input.environment),
    ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
  };
  const spawnCommand = yield* resolveSpawnCommand(
    input.binaryPath,
    codexAppServerArgs(input.launchArgs),
    { env: environment, extendEnv: true },
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: environment,
        extendEnv: true,
        forceKillAfter: CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER,
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new CodexErrors.CodexAppServerSpawnError({
            command: `${input.binaryPath} app-server`,
            cause,
          }),
      ),
    );
  const clientContext = yield* Layer.build(CodexClient.layerChildProcess(child));
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );
  // Register before the handshake. With a warm cache Codex can send this
  // notification before the first list returns.
  const skillsChanged = yield* Deferred.make<void>();
  yield* client.handleServerNotification("skills/changed", () =>
    Deferred.succeed(skillsChanged, undefined).pipe(Effect.asVoid),
  );
  const initialSyncDeadline = DateTime.toEpochMillis(yield* DateTime.now) + 3500;
  const initialize = yield* client.request("initialize", buildCodexInitializeParams()).pipe(
    // npm can leave a runnable JS wrapper without its optional native binary.
    // Exiting before initialize is a startup failure, even though spawn worked.
    Effect.catchTags({
      CodexAppServerProcessExitedError: (cause) =>
        Effect.fail(
          new CodexErrors.CodexAppServerSpawnError({
            command: `${input.binaryPath} app-server`,
            cause,
          }),
        ),
    }),
  );
  yield* client.notify("initialized", undefined);
  // Newly launched helpers can return just local skills while Codex
  // retrieves its account plugins. Wait for its event alongside model/list
  // and retry at most once. Never resurrect stale entries from another
  // account or interpret a plugin directory as an enabled skill.
  const readSkills = Effect.fn("readCodexSkills")(function* (
    cwd: string,
    forceReload = false,
    allowRemote = true,
    deadline = Infinity,
  ) {
    const first = yield* client.request("skills/list", {
      cwds: [cwd],
      ...(forceReload ? { forceReload: true } : {}),
    });
    if (
      !allowRemote ||
      first.data.length === 0 ||
      first.data.some((row) =>
        row.skills.some(
          (skill) =>
            skill.pluginId?.endsWith("@openai-curated-remote") ||
            /[\\/]plugins[\\/]cache[\\/]openai-curated-remote[\\/]/.test(skill.path),
        ),
      )
    )
      return first;
    if (!first.data.some((row) => row.skills.some((skill) => skill.scope !== "repo"))) return first;
    const stop = Math.min(initialSyncDeadline, deadline - 1000);
    if (
      (yield* withCodexDiscoveryDeadline(
        Deferred.await(skillsChanged).pipe(Effect.as(true)),
        stop,
      )) !== true
    )
      return first;
    const again = yield* withCodexDiscoveryDeadline(
      client.request("skills/list", { cwds: [cwd], forceReload: true }),
      deadline - 100,
      2000,
    ).pipe(Effect.orElseSucceed(() => undefined));
    return again?.data.some((row) => row.cwd === cwd && !row.errors.length) ? again : first;
  });
  return { client, initialize, readSkills };
});

const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly cwd: string;
  readonly customModels?: ReadonlyArray<CustomModelSetting>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly skipNativeUsage?: boolean;
}) {
  const spawnedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
  const { client, initialize, readSkills } = yield* withCodexAppServerClient(input);

  // Extract the version string after the first '/' in userAgent, up to the next space or the end
  const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
  const version = versionMatch ? versionMatch[1] : undefined;

  const accountResponse = yield* client.request("account/read", {});
  if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
    return {
      account: accountResponse,
      version,
      models: appendCustomCodexModels([], input.customModels ?? []),
      skills: [],
    } satisfies CodexAppServerProviderSnapshot;
  }

  const deadlineMs = spawnedAtMs + CODEX_AUTH_PROBE_TIMEOUT_MS - CODEX_DISCOVERY_MARGIN_MS;
  let configProblem: string | undefined;
  const [skillsResponse, listing, rateLimits, nativeConfig] = yield* Effect.all(
    [
      withCodexDiscoveryDeadline(
        readSkills(input.cwd, false, accountResponse.account?.type === "chatgpt", deadlineMs),
        deadlineMs,
      ),
      accountResponse.account?.type === "chatgpt"
        ? requestCodexChatGptModels({
            client,
            codexHome: initialize.codexHome,
            spawnedAtMs,
            deadlineMs,
          })
        : withCodexDiscoveryDeadline(requestAllCodexModels(client), deadlineMs).pipe(
            Effect.map((models) => ({ models, limits: undefined })),
          ),
      // Usage is an enrichment: a failure or a slow answer degrades to "no
      // usage this probe" rather than costing the account and models.
      input.skipNativeUsage
        ? Effect.succeed(undefined)
        : withCodexDiscoveryDeadline(
            client.request("account/rateLimits/read", null),
            deadlineMs,
          ).pipe(
            Effect.map((response): CodexRateLimitsProbe =>
              response
                ? {
                    snapshot: response.rateLimits,
                    rateLimitsByLimitId: response.rateLimitsByLimitId,
                    resetCredits: response.rateLimitResetCredits,
                    accountId: response.accountId,
                  }
                : { failure: "Codex did not answer the usage request." },
            ),
            Effect.catch((error) =>
              Effect.logDebug("Codex rate-limit read failed.", { cause: error }).pipe(
                Effect.as<CodexRateLimitsProbe>({ failure: codexRateLimitsFailureMessage(error) }),
              ),
            ),
          ),
      withCodexDiscoveryDeadline(
        client.request("config/read", { cwd: input.cwd }),
        deadlineMs,
        CONFIG_PROBE_TIMEOUT_MS,
      ).pipe(
        Effect.map((response) => response?.config),
        Effect.catch((error) => {
          configProblem = codexConfigProblem(error);
          return Effect.logDebug("Codex config read failed.", { cause: error }).pipe(
            Effect.as(undefined),
          );
        }),
      ),
    ],
    { concurrency: "unbounded" },
  );

  // New threads start on what Codex itself is configured to use; T3's own
  // ranking only applies when config.toml names no model.
  const { models, limits } = listing ?? {};
  const catalog = appendCustomCodexModels(
    nativeConfig
      ? (models ?? []).map((model) =>
          withModelCompaction(
            model,
            codexCompaction(
              nativeConfig,
              model.capabilities?.contextWindow,
              limits?.get(model.slug),
            ),
          ),
        )
      : (models ?? []),
    input.customModels ?? [],
  );
  const nativeModel = nativeConfig?.model ?? undefined;
  const desktop = enabledDesktopPlugins(nativeConfig?.plugins);
  const withNativeDefaults = applyNativeModelDefaults(catalog, {
    model: nativeModel,
    options: {
      reasoningEffort: nativeConfig?.model_reasoning_effort ?? undefined,
      serviceTier: nativeConfig?.service_tier ?? undefined,
    },
  });
  return {
    account: accountResponse,
    ...(rateLimits ? { rateLimits } : {}),
    ...(configProblem ? { configProblem } : {}),
    ...(desktop.length ? { desktopPlugins: desktop } : {}),
    ...(nativeConfig
      ? {
          nativeAutoCompactTokens: configuredCompactLimit(
            nativeConfig.model_auto_compact_token_limit,
          ),
        }
      : {}),
    version,
    models:
      models === undefined
        ? undefined
        : resolveNativeModel(catalog, nativeModel) === undefined
          ? applyPreferredCodexDefaultModel(withNativeDefaults)
          : withNativeDefaults,
    skills: skillsResponse ? parseCodexSkillsListResponse(skillsResponse, input.cwd) : [],
  } satisfies CodexAppServerProviderSnapshot;
});

export const probeCodexSkillsForCwd = Effect.fn("probeCodexSkillsForCwd")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const { readSkills } = yield* withCodexAppServerClient(input);
  const skillsResponse = yield* readSkills(input.cwd);
  return parseCodexSkillsListResponse(skillsResponse, input.cwd);
});

// Long enough for a burst of workspace switches; short because the helper holds the user's
// binary open, and Windows refuses to overwrite or delete a running executable.
const CODEX_SKILLS_HELPER_IDLE_TTL = "30 seconds";

/** Reuses one app-server per launch identity; each read passes its cwd and rescans from disk. */
export const makeCodexSkillsProbe = Effect.fn("makeCodexSkillsProbe")(function* () {
  const helpers = yield* RcMap.make({
    lookup: (launch: {
      readonly binaryPath: string;
      readonly homePath?: string;
      readonly launchArgs?: string;
      readonly environment: NodeJS.ProcessEnv;
    }) =>
      withCodexAppServerClient({ ...launch, cwd: process.cwd() }).pipe(
        Effect.map(({ readSkills }) => readSkills),
      ),
    idleTimeToLive: CODEX_SKILLS_HELPER_IDLE_TTL,
  });
  return Effect.fn("CodexSkillsProbe.probe")(function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv;
  }) {
    const { cwd, ...rest } = input;
    const launch = {
      ...rest,
      environment: rest.environment ?? process.env,
    };
    // Retire helpers for a previous binary, home, credentials, or launch options.
    const stale = Array.from(yield* RcMap.keys(helpers)).filter(
      (key) => !Equal.equals(key, launch),
    );
    yield* Effect.forEach(stale, (key) => RcMap.invalidate(helpers, key), { discard: true });
    const skillsResponse = yield* RcMap.get(helpers, launch).pipe(
      Effect.flatMap((readSkills) => readSkills(cwd, true)),
      Effect.scoped,
      // RcMap keeps a failed spawn, and a dead helper keeps failing; drop it so the retry respawns.
      Effect.onError(() => RcMap.invalidate(helpers, launch)),
      Effect.retry({ times: 1 }),
    );
    return parseCodexSkillsListResponse(skillsResponse, cwd);
  });
});

const emptyCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] =>
  appendCustomCodexModels([], codexSettings.customModels);

const CODEX_SLASH_COMMANDS: ServerProvider["slashCommands"] = [
  COMPACT_SLASH_COMMAND,
  CODEX_SIDE_SLASH_COMMAND,
  {
    name: "goal",
    description: "Set a goal Codex keeps working toward until it is done",
    input: { hint: "Objective, or pause, resume, clear" },
  },
  {
    name: "feedback",
    description: "Send this thread and Codex logs to OpenAI",
    input: { hint: "Describe the issue (optional)" },
  },
];

const makePendingCodexProvider = (
  codexSettings: CodexSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = emptyCodexModelsFromSettings(codexSettings);

    if (!codexSettings.enabled) {
      return buildServerProvider({
        presentation: CODEX_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        skills: [],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex is disabled in SSHCode settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      skills: [],
      slashCommands: CODEX_SLASH_COMMANDS,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex has not been checked yet.",
      },
    });
  });

function accountProbeStatus(
  { account, rateLimits }: CodexAppServerProviderSnapshot,
  signInCommand: string,
): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const usage = rateLimits && "snapshot" in rateLimits ? rateLimits : undefined;
  // The usage read reports the current plan while the sign-in token can lag.
  const rateLimitPlanType = usage?.rateLimitsByLimitId?.codex?.planType ?? usage?.snapshot.planType;
  const authLabel = codexAccountAuthLabel(account.account, rateLimitPlanType);
  const authEmail = codexAccountEmail(account.account);
  // One email can hold several workspaces, each with its own quota; the usage
  // read names the one this login draws on.
  const workspaceId = usage?.accountId?.trim();
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: `Codex is signed out. In a terminal on this computer, run \`${signInCommand}\`, then refresh.`,
    };
  }

  return { status: "ready", auth };
}

/** The version of a Codex whose app-server did not work. Null when it does not say. */
const readCodexVersion = (binaryPath: string, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const env = codexAppServerEnvironment(environment);
    const launch = yield* resolveSpawnCommand(binaryPath, ["--version"], { env, extendEnv: true });
    const { stdout } = yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(launch.command, launch.args, {
        env,
        extendEnv: true,
        shell: launch.shell,
        forceKillAfter: CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER,
      }),
    );
    return parseGenericCliVersion(stdout);
  }).pipe(
    Effect.scoped,
    Effect.timeout(VERSION_TIMEOUT_MS),
    Effect.orElseSucceed(() => null),
  );

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly cwd: string;
    readonly customModels: ReadonlyArray<CustomModelSetting>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly skipNativeUsage?: boolean;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
  > = probeCodexAppServerProvider,
  environment?: NodeJS.ProcessEnv,
  managedAuth?: ServerProvider["auth"],
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolvedEnvironment = environment ?? process.env;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const emptyModels = emptyCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in SSHCode settings.",
      },
    });
  }

  const probeResult = yield* probe({
    binaryPath: codexSettings.binaryPath,
    homePath: codexSettings.homePath,
    launchArgs: resolveCodexLaunchArgs(codexSettings.launchArgs, resolvedEnvironment),
    cwd: process.cwd(),
    customModels: codexSettings.customModels,
    environment: resolvedEnvironment,
    ...(managedAuth ? { skipNativeUsage: true } : {}),
  }).pipe(
    Effect.timeoutOption(Duration.millis(CODEX_AUTH_PROBE_TIMEOUT_MS)),
    Effect.scoped,
    Effect.result,
  );

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    const version = installed
      ? yield* readCodexVersion(codexSettings.binaryPath, resolvedEnvironment)
      : null;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      slashCommands: CODEX_SLASH_COMMANDS,
      probe: {
        installed,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? isProviderVersionTooOld("codex", version)
            ? `Codex ${version} is too old for SSHCode. Update it in Settings › Providers, or the way you installed it, then refresh.`
            : `Codex is installed but did not start as expected: ${error.message}.`
          : codexSettings.binaryPath === "codex"
            ? `Codex is not installed on this computer; the ChatGPT app alone is not enough. Choose Continue with ChatGPT in Settings › Providers › Add provider, or run \`${agentInstallCommand("codex", (yield* HostProcess.Platform) === "win32")}\` in a terminal here, then refresh. If it is installed somewhere unusual, set Settings › Providers › Codex › Binary path.`
            : `Could not start Codex at \`${codexSettings.binaryPath}\`. Check Settings › Providers › Codex › Binary path.`,
      },
    });
  }

  if (Option.isNone(probeResult.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      slashCommands: CODEX_SLASH_COMMANDS,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        refreshing: true,
        message: "Codex took too long to answer. SSHCode checks it again by itself.",
      },
    });
  }

  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const folder = codexSettings.homePath
    ? expandHomePath(codexSettings.homePath, home)
    : resolvedEnvironment.CODEX_HOME || path.join(home, ".codex");
  const snapshot = probeResult.success.value;
  const accountStatus = managedAuth
    ? { status: "ready" as const, auth: managedAuth, message: undefined }
    : accountProbeStatus(snapshot, yield* codexSignInCommand(folder));
  const usageLimits =
    snapshot.account.account?.type === "apiKey"
      ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
      : snapshot.rateLimits === undefined || "failure" in snapshot.rateLimits
        ? makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            ...(snapshot.rateLimits ? { message: snapshot.rateLimits.failure } : {}),
          })
        : codexRateLimitsToLimits({
            snapshot: snapshot.rateLimits.snapshot,
            rateLimitsByLimitId: snapshot.rateLimits.rateLimitsByLimitId,
            resetCredits: snapshot.rateLimits.resetCredits,
            checkedAt,
          });

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    nativeAutoCompactTokens: snapshot.nativeAutoCompactTokens,
    desktopPlugins: snapshot.desktopPlugins,
    homeInstructions: yield* homeInstructions(folder, "codex"),
    models: snapshot.models ?? emptyModels,
    skills: snapshot.skills,
    slashCommands: CODEX_SLASH_COMMANDS,
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status:
        accountStatus.status === "ready" &&
        (snapshot.models === undefined || snapshot.configProblem !== undefined)
          ? "warning"
          : accountStatus.status,
      auth: accountStatus.auth,
      ...(accountStatus.message
        ? { message: accountStatus.message }
        : snapshot.configProblem !== undefined
          ? {
              message: `Codex cannot read its settings and starts no chat until this is fixed: ${snapshot.configProblem}`,
            }
          : snapshot.models === undefined
            ? { message: "Codex did not return its model catalog in time." }
            : {}),
      ...(managedAuth ? {} : { usageLimits }),
    },
  });
});

// NOTE: the singleton `CodexProviderLive` Layer has been removed as part of
// the per-instance-driver refactor. `CodexDriver.create()` builds a managed
// snapshot per instance (each with its own `CodexSettings`) and hands the
// resulting `ManagedServerProvider` back as `ProviderInstance.snapshot`.
//
// The `makePendingCodexProvider` and `checkCodexProviderStatus` helpers are
// re-exported for use by `CodexDriver`.
export { makePendingCodexProvider };
