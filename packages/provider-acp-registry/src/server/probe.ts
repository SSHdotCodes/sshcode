import { acpAdvertisedSkillNames } from "@t3tools/provider-acp/server/skillDispatch";
import {
  AcpRegistryListProvidersResult,
  AcpRegistryOperationError,
  AcpRegistryListSessionsResult,
  AcpRegistryProbeResult,
  type AcpRegistryProbeAuthMethod,
  type AcpRegistryProbeModel,
  type AcpRegistryUrlAuthAction,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { AcpRegistrySettings, isRegistryAcpInstance } from "../settings.ts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  findModelConfigOption,
  parseSessionModeState,
} from "@t3tools/provider-acp/server/runtimeModel";
import {
  flattenSelectChoices,
  acpProviderOptionDescriptors,
} from "@t3tools/provider-acp/server/sessionConfig";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import { miniMaxKeySignIn } from "./minimaxAcp.ts";
import { VIBE_AGENT_ID } from "./vibeSession.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const MAX_AUTH_METHODS = 32;
const MAX_MODELS = 256;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;
const MAX_COMMAND_LINE_LENGTH = 2_048;
// Covers a cold package command launch and ACP initialization after registry
// preparation globally installs the exact package.
const PROBE_TIMEOUT_SECONDS = 60;
const PROBE_TIMEOUT = `${PROBE_TIMEOUT_SECONDS} seconds`;
const COMMAND_ADVERTISEMENT_GRACE = "500 millis";
// A managed check publishes discovery before spending its larger background budget.
const MODEL_OPTION_SWEEP_BUDGET = "20 seconds";
const BACKGROUND_SWEEP_BUDGET = "75 seconds";
const MODEL_OPTION_SWEEP_STEP = "6 seconds";
const MAX_SWEPT_MODELS = 128;

/**
 * Whether the picker lists a model under the instance's hidden prefixes: an entry hides the
 * models it starts, and a `!prefix` entry keeps what another entry hides (Devin hides its 108
 * Fusion pairings but keeps its default one).
 */
export function isListedAcpRegistryModel(
  id: string,
  hiddenModelPrefixes: ReadonlyArray<string>,
): boolean {
  const kept = hiddenModelPrefixes.some(
    (prefix) => prefix.startsWith("!") && prefix.length > 1 && id.startsWith(prefix.slice(1)),
  );
  return (
    kept ||
    !hiddenModelPrefixes.some(
      (prefix) => prefix !== "" && !prefix.startsWith("!") && id.startsWith(prefix),
    )
  );
}

/** Launches without a thread grant must not inherit a parent agent's bridge. */
export function stripAcpBridgeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...environment };
  for (const key of Object.keys(clean)) {
    if (key.toUpperCase().startsWith("T3_ACP_MCP_")) delete clean[key];
  }
  return clean;
}

export function unscopedAcpSpawn(
  spawn: AcpSessionRuntime.AcpSpawnInput,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    ...spawn,
    env: stripAcpBridgeEnvironment({
      ...(spawn.extendEnv === false ? {} : process.env),
      ...spawn.env,
    }),
    extendEnv: false,
  };
}

const boundedText = (value: string, maximumLength: number): string =>
  value.trim().slice(0, maximumLength);

const boundedOpaqueValue = (value: string, maximumLength: number): string | undefined =>
  value.length > 0 && value === value.trim() && value.length <= maximumLength ? value : undefined;

/**
 * The session's reasoning option with the levels a model advertises in `_meta`, in the
 * shape Grok uses. Null when the model has none, undefined when it says nothing.
 */
function advertisedReasoningEffort(
  option: EffectAcpSchema.SessionConfigOption | undefined,
  meta: Readonly<Record<string, unknown>> | null | undefined,
): AcpRegistryProbeModel["reasoningEffort"] {
  if (option?.type !== "select" || meta == null) return undefined;
  if (meta.supportsReasoningEffort === false) return null;
  // Vibe advertises levels directly on each model choice, including an
  // empty list for models without reasoning. Discovery needn't select one.
  const levels = Array.isArray(meta.reasoningEfforts)
    ? meta.reasoningEfforts
    : Array.isArray(meta.thinking_levels)
      ? meta.thinking_levels
          .slice(0, MAX_MODELS)
          .flatMap((level: unknown) =>
            typeof level === "string" && level
              ? [{ value: level, label: level.charAt(0).toUpperCase() + level.slice(1) }]
              : [],
          )
      : undefined;
  if (levels === undefined) return undefined;
  const options = levels.flatMap((level: unknown) =>
    typeof level === "object" &&
    level !== null &&
    "value" in level &&
    typeof level.value === "string"
      ? [
          {
            value: level.value,
            name: "label" in level && typeof level.label === "string" ? level.label : level.value,
          },
        ]
      : [],
  );
  const currentValue = typeof meta.reasoningEffort === "string" ? meta.reasoningEffort : "";
  return (
    acpProviderOptionDescriptors({
      configOptions: [{ ...option, options, currentValue }],
      modeState: undefined,
    })[0] ?? null
  );
}

export function normalizeAcpRegistryWebUrl(value: string): string | undefined {
  if (value.length > 2_048 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

function normalizedModel(id: string, candidate: AcpRegistryProbeModel): AcpRegistryProbeModel {
  return {
    id,
    name: boundedText(candidate.name, MAX_NAME_LENGTH) || id,
    description:
      candidate.description === null
        ? null
        : boundedText(candidate.description, MAX_DESCRIPTION_LENGTH) || null,
  };
}

function normalizeModels(
  candidates: ReadonlyArray<AcpRegistryProbeModel>,
  currentModelId: string | null,
): ReadonlyArray<AcpRegistryProbeModel> {
  const seen = new Set<string>();
  const models: Array<AcpRegistryProbeModel> = [];
  for (const candidate of candidates) {
    if (models.length === MAX_MODELS) break;
    const id = boundedOpaqueValue(candidate.id, MAX_ID_LENGTH);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    models.push(normalizedModel(id, candidate));
  }
  // Keep the running model visible even when its advertised position exceeds the cap.
  if (currentModelId !== null && models.length === MAX_MODELS && !seen.has(currentModelId)) {
    const current = candidates.find((candidate) => candidate.id === currentModelId);
    if (current !== undefined) {
      models[MAX_MODELS - 1] = normalizedModel(currentModelId, current);
    }
  }
  return models;
}

/** Agent spawn recipe used to compose runnable terminal-auth command lines. */
export interface AcpRegistryAuthSpawnContext {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./-]+$/u;

function shellDisplayToken(token: string): string {
  return SHELL_SAFE_TOKEN.test(token) ? token : `'${token.replaceAll("'", `'\\''`)}'`;
}

function terminalAuthCommand(
  method: Extract<EffectAcpSchema.AuthMethod, { readonly type: "terminal" }>,
  spawn: AcpRegistryAuthSpawnContext,
): string | undefined {
  const environmentPrefix = Object.entries(method.env ?? {}).map(
    ([name, value]) => `${name}=${shellDisplayToken(value)}`,
  );
  const command = [spawn.command, ...spawn.args, ...(method.args ?? [])].map(shellDisplayToken);
  const displayCommand = [...environmentPrefix, ...command].join(" ");
  return displayCommand.length <= MAX_COMMAND_LINE_LENGTH ? displayCommand : undefined;
}

export function normalizeAcpRegistryAuthMethods(
  methods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  spawn?: AcpRegistryAuthSpawnContext,
): ReadonlyArray<AcpRegistryProbeAuthMethod> {
  const normalized: Array<AcpRegistryProbeAuthMethod> = [];
  for (const method of methods ?? []) {
    const id = boundedOpaqueValue(method.id, MAX_ID_LENGTH);
    if (id === undefined) continue;
    const type = method.type ?? "agent";
    const envVarNames =
      type === "env_var" && "vars" in method
        ? method.vars
            .flatMap((variable) => {
              const name = boundedOpaqueValue(variable.name, MAX_ID_LENGTH);
              return name === undefined ? [] : [name];
            })
            .slice(0, 16)
        : [];
    const command =
      spawn !== undefined && "type" in method && method.type === "terminal"
        ? terminalAuthCommand(method, spawn)
        : undefined;
    const link =
      type === "env_var" && "link" in method && method.link
        ? normalizeAcpRegistryWebUrl(method.link)
        : undefined;
    normalized.push({
      id,
      name: boundedText(method.name, MAX_NAME_LENGTH) || id,
      description:
        method.description == null
          ? null
          : boundedText(method.description, MAX_DESCRIPTION_LENGTH) || null,
      type,
      ...(command === undefined ? {} : { command }),
      ...(envVarNames.length > 0 ? { envVarNames } : {}),
      ...(link === undefined ? {} : { link }),
    });
    if (normalized.length === MAX_AUTH_METHODS) break;
  }
  return normalized;
}

export interface AcpRegistryAvailableCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

export interface AcpRegistryLiveConfiguration {
  readonly models: ReadonlyArray<AcpRegistryProbeModel>;
  readonly currentModelId: string | null;
  readonly configOptions: AcpRegistryProbeResult["configOptions"];
  readonly modelOptionIds?: NonNullable<AcpRegistryProbeResult["modelOptionIds"]>;
}

/** Normalizes volatile session configuration using the same bounds as discovery probes. */
export function normalizeAcpRegistryLiveConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeState?: Parameters<typeof acpProviderOptionDescriptors>[0]["modeState"],
  modelState?: EffectAcpSchema.SessionModelState | null,
): AcpRegistryLiveConfiguration {
  const modelOption = findModelConfigOption(configOptions);
  const currentModelId =
    modelOption?.type === "select" ? modelOption.currentValue : modelState?.currentModelId;
  const choices = modelOption ? flattenSelectChoices(modelOption.options) : undefined;
  const candidates =
    choices === undefined
      ? (modelState?.availableModels ?? []).map((model) => ({
          id: model.modelId,
          name: model.name,
          description: model.description ?? null,
        }))
      : choices.map((model) => ({
          id: model.value,
          name: model.name,
          description: model.description ?? null,
        }));
  const boundedCurrentModelId =
    currentModelId === undefined
      ? null
      : (boundedOpaqueValue(currentModelId, MAX_ID_LENGTH) ?? null);
  const effortOption = configOptions.find((option) => option.category === "thought_level");
  const models = normalizeModels(candidates, boundedCurrentModelId).map((model) => {
    const reasoningEffort = advertisedReasoningEffort(
      effortOption,
      modelState?.availableModels.find((info) => info.modelId === model.id)?._meta ??
        choices?.find((choice) => choice.value === model.id)?._meta,
    );
    return reasoningEffort === undefined ? model : { ...model, reasoningEffort };
  });
  const descriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  const modelOptionIds = new Set(
    configOptions
      .filter((option) => option.category === "thought_level" || option.category === "model_config")
      .map((option) => option.id),
  );
  return {
    models,
    currentModelId: models.some((model) => model.id === boundedCurrentModelId)
      ? boundedCurrentModelId
      : null,
    configOptions: descriptors,
    modelOptionIds: descriptors
      .filter((descriptor) => modelOptionIds.has(descriptor.id))
      .map((descriptor) => descriptor.id),
  };
}

const emptyAcpRegistryAvailableCommands = (): AcpRegistryAvailableCommands => ({
  slashCommands: [],
  skills: [],
});

/**
 * Splits the latest ACP command advertisement into T3's `/` and `$` menus.
 * Codex ACP prefixes skills with `$`, Qwen advertises their names separately,
 * and Devin marks individual commands with a category.
 */
export function normalizeAcpRegistryCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
  meta?: unknown,
): AcpRegistryAvailableCommands {
  const advertisedSkills = acpAdvertisedSkillNames(meta);
  const seen = new Set<string>();
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];
  for (const command of commands) {
    const name = boundedOpaqueValue(command.name, MAX_ID_LENGTH);
    if (name === undefined) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = boundedText(command.description, MAX_DESCRIPTION_LENGTH);
    const hint = command.input ? boundedText(command.input.hint, MAX_DESCRIPTION_LENGTH) : "";
    if (
      name.startsWith("$") ||
      advertisedSkills.has(name) ||
      command._meta?.["cognition.ai/category"] === "Skills"
    ) {
      const skillName = boundedOpaqueValue(name.replace(/^\$/u, ""), MAX_ID_LENGTH);
      if (skillName === undefined) continue;
      skills.push({
        name: skillName,
        ...(description ? { description } : {}),
        path: `acp://skill/${encodeURIComponent(skillName)}`,
        scope: "agent",
        enabled: true,
      });
    } else {
      slashCommands.push({
        name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      });
    }
  }
  return { slashCommands, skills };
}

/** Builds the bounded wire result from a successfully created disposable ACP session. */
export function acpRegistryProbeResult(
  instanceId: ProviderInstanceId,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  icon: string | null = null,
  spawn?: AcpRegistryAuthSpawnContext,
  modelOptions: ReadonlyMap<string, ReadonlyArray<ProviderOptionDescriptor>> = new Map(),
): AcpRegistryProbeResult {
  const liveConfiguration = normalizeAcpRegistryLiveConfiguration(
    started.sessionSetupResult.configOptions ?? [],
    parseSessionModeState(started.sessionSetupResult),
    started.sessionSetupResult.models,
  );
  const models = liveConfiguration.models.map((model) => {
    const options = modelOptions.get(model.id);
    return options === undefined ? model : { ...model, options };
  });
  return AcpRegistryProbeResult.make({
    instanceId,
    ready: true,
    icon,
    authMethods: normalizeAcpRegistryAuthMethods(started.initializeResult.authMethods, spawn),
    sessionManagement: {
      canList: started.initializeResult.agentCapabilities?.sessionCapabilities?.list != null,
      canLoad: started.initializeResult.agentCapabilities?.loadSession === true,
      canResume: started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null,
      canLogout: started.initializeResult.agentCapabilities?.auth?.logout != null,
      canDelete: started.initializeResult.agentCapabilities?.sessionCapabilities?.delete != null,
      canConfigureProviders: started.initializeResult.agentCapabilities?.providers != null,
    },
    ...liveConfiguration,
    models,
  });
}

/** The options a config snapshot describes only for its current model. */
function currentModelOptions(configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>): {
  readonly modelId: string | null;
  readonly options: ReadonlyArray<ProviderOptionDescriptor>;
} {
  const live = normalizeAcpRegistryLiveConfiguration(configOptions);
  const ids = new Set(live.modelOptionIds ?? []);
  return {
    modelId: live.currentModelId,
    options: live.configOptions.filter((descriptor) => ids.has(descriptor.id)),
  };
}

/**
 * Which of a session's models need no reading: their saved options were read from the same
 * version, model list and sign-in. Asked once per check, after the agent listed its models.
 */
export type AcpRegistrySavedModelIds = (session: {
  readonly modelIds: ReadonlyArray<string>;
  /** The version the agent gave for itself; its settings may only name a program. */
  readonly agentVersion: string | null;
}) => Effect.Effect<ReadonlySet<string>>;

/**
 * Agents such as Devin describe effort levels and speeds only for the session's current
 * model, so the probe switches its throwaway session through the listed models once to read
 * them, then switches back in case the agent remembers the last pick.
 */
export const readAcpRegistryModelOptions = Effect.fnUntraced(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  hiddenModelPrefixes: ReadonlyArray<string>,
  knownModels: ReadonlyArray<ServerProviderModel> = [],
  sweep: {
    readonly readModelIds?: ReadonlySet<string>;
    readonly savedModelIds?: AcpRegistrySavedModelIds;
    readonly probeWithoutInitialOptions?: boolean;
    readonly onProgress?: (
      found: ReadonlyMap<string, ReadonlyArray<ProviderOptionDescriptor>>,
    ) => Effect.Effect<void>;
  } = {},
) {
  const found = new Map<string, ReadonlyArray<ProviderOptionDescriptor>>();
  const configOptions = started.sessionSetupResult.configOptions ?? [];
  const modelOption = findModelConfigOption(configOptions);
  const live = normalizeAcpRegistryLiveConfiguration(
    configOptions,
    undefined,
    started.sessionSetupResult.models,
  );
  const initialModelId = live.currentModelId;
  if (
    modelOption?.type !== "select" ||
    initialModelId === null ||
    ((live.modelOptionIds ?? []).length === 0 && !sweep.probeWithoutInitialOptions)
  )
    return found;
  // A busy agent can take longer than the budget: models an earlier check already read go
  // last, so successive checks fill in the rest.
  const optionIds = new Set(live.modelOptionIds);
  const known = new Set(
    knownModels
      .filter((model) =>
        model.capabilities?.optionDescriptors?.some((descriptor) => optionIds.has(descriptor.id)),
      )
      .map((model) => model.slug),
  );
  for (const id of sweep.readModelIds ?? []) known.add(id);
  found.set(initialModelId, currentModelOptions(configOptions).options);
  const listed = live.models.filter(
    (model) =>
      model.id !== initialModelId &&
      model.reasoningEffort === undefined &&
      isListedAcpRegistryModel(model.id, hiddenModelPrefixes),
  );
  const saved = sweep.savedModelIds
    ? yield* sweep.savedModelIds({
        modelIds: live.models.map((model) => model.id),
        agentVersion: started.initializeResult?.agentInfo?.version ?? null,
      })
    : new Set<string>();
  const unsaved = listed.filter((model) => !saved.has(model.id));
  const targets = [
    ...unsaved.filter((model) => !known.has(model.id)),
    ...unsaved.filter((model) => known.has(model.id)),
  ].slice(0, MAX_SWEPT_MODELS);
  if (targets.length === 0) return found;
  if (sweep.onProgress) yield* sweep.onProgress(found);
  let lastPublished = yield* Clock.currentTimeMillis;
  yield* Effect.forEach(
    targets,
    (model) =>
      runtime.setConfigOption(modelOption.id, model.id).pipe(
        Effect.timeout(MODEL_OPTION_SWEEP_STEP),
        Effect.flatMap((response) => {
          const current = currentModelOptions(response.configOptions ?? []);
          if (current.modelId !== model.id) return Effect.void;
          found.set(model.id, current.options);
          const publish = sweep.onProgress;
          if (!publish) return Effect.void;
          return Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (now - lastPublished < 10_000) return;
            lastPublished = now;
            yield* publish(found);
          });
        }),
        Effect.ignore,
      ),
    { discard: true },
  ).pipe(
    Effect.timeoutOption(sweep.onProgress ? BACKGROUND_SWEEP_BUDGET : MODEL_OPTION_SWEEP_BUDGET),
    Effect.ensuring(
      Effect.suspend(() => runtime.setConfigOption(modelOption.id, initialModelId)).pipe(
        Effect.interruptible,
        Effect.timeoutOption(MODEL_OPTION_SWEEP_STEP),
        Effect.ignore,
      ),
    ),
  );
  return found;
});

export function acpRegistryProbeFailure(
  error: EffectAcpErrors.AcpError,
  authMethods: ReadonlyArray<AcpRegistryProbeAuthMethod> = [],
  authAction?: AcpRegistryUrlAuthAction,
): AcpRegistryOperationError {
  const detail = error._tag === "AcpTransportError" && error.detail ? error.detail : error.message;
  const authenticationFailed =
    (error._tag === "AcpRequestError" && error.code === -32000) ||
    /\b(?:authenticat(?:e|ed|es|ing|ion)|credentials?|log(?:[\s-]+)?in)\b/iu.test(detail);
  return new AcpRegistryOperationError({
    reason: authenticationFailed ? "authentication_failed" : "probe_failed",
    message: authenticationFailed
      ? "This agent is not signed in, or its sign-in did not work. Sign in again."
      : "This agent did not start a test chat. Check that its program works in a terminal, then try again.",
    cause: error,
    ...(authMethods.length > 0 ? { authMethods } : {}),
    ...(authAction === undefined ? {} : { authAction }),
  });
}

export interface AcpRegistryConfigurationProbeInput {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The models an earlier check published; ones whose own options it knew are read last. */
  readonly knownModels?: ReadonlyArray<ServerProviderModel>;
  readonly readModelIds?: ReadonlySet<string>;
  readonly savedModelIds?: AcpRegistrySavedModelIds;
  readonly onInitialized?: (
    authMethods: ReadonlyArray<AcpRegistryProbeAuthMethod>,
  ) => Effect.Effect<void>;
  readonly onProgress?: (result: AcpRegistryConfigurationProbeResult) => Effect.Effect<void>;
}

type AcpRegistryManagementInput = AcpRegistryConfigurationProbeInput;

export interface AcpRegistryConfigurationProbeResult {
  readonly probe: AcpRegistryProbeResult;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

export type AcpRegistryConfigurationProbe<Requirements = never> = (
  input: AcpRegistryConfigurationProbeInput,
) => Effect.Effect<AcpRegistryConfigurationProbeResult, AcpRegistryOperationError, Requirements>;

/** Starts and immediately disposes an ACP session for one already-decoded configuration. */
export const probeAcpRegistryConfiguration = Effect.fn("AcpRegistryProbe.probeConfiguration")(
  function* (
    input: AcpRegistryConfigurationProbeInput,
  ): Effect.fn.Return<
    AcpRegistryConfigurationProbeResult,
    AcpRegistryOperationError,
    AcpRegistrySupport.AcpRegistryCatalog | ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto
  > {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);

    const start = Effect.gen(function* () {
      // Resolution may install a missing registry package. Keep it inside the
      // probe deadline so a provider refresh cannot inherit the installer's
      // much longer timeout.
      const resolved = yield* catalog
        .resolve(input.settings, input.cwd, stripAcpBridgeEnvironment(input.environment))
        .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError));
      const authMethodsRef = yield* Ref.make<ReadonlyArray<AcpRegistryProbeAuthMethod>>([]);
      const authActionRef = yield* Ref.make<AcpRegistryUrlAuthAction | undefined>(undefined);
      const runtimeCoordinator = yield* Effect.serviceOption(
        AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
      );
      const runtimeContext = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn: unscopedAcpSpawn(resolved.spawn),
          cwd: input.cwd,
          clientCapabilities: {
            auth: { terminal: Option.isSome(pty) },
            elicitation: { url: {} },
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
          authenticateOnAuthRequired: false,
          onInitialized: (initializeResult) => {
            const normalized = normalizeAcpRegistryAuthMethods(initializeResult.authMethods, {
              command: (resolved.launcher ?? resolved.spawn).command,
              args: (resolved.launcher ?? resolved.spawn).args,
            });
            return Ref.set(authMethodsRef, normalized).pipe(
              Effect.andThen(input.onInitialized ? input.onInitialized(normalized) : Effect.void),
            );
          },
          ...(input.settings.authMethodId ? { authMethodId: input.settings.authMethodId } : {}),
          ...miniMaxKeySignIn(input.settings, input.environment),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Layer.succeed(Crypto.Crypto, crypto),
            ),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(runtimeContext),
      );
      const commandsRef = yield* Ref.make<AcpRegistryAvailableCommands>(
        emptyAcpRegistryAvailableCommands(),
      );
      const commandsAdvertised = yield* Deferred.make<void>();
      yield* runtime.handleElicitation((request) =>
        Effect.gen(function* () {
          if (
            request.mode !== "url" ||
            !("url" in request) ||
            !("elicitationId" in request) ||
            typeof request.url !== "string" ||
            typeof request.elicitationId !== "string"
          ) {
            return { action: "decline" } as const;
          }
          const url = normalizeAcpRegistryWebUrl(request.url);
          const elicitationId = boundedOpaqueValue(request.elicitationId, MAX_ID_LENGTH);
          if (url === undefined || elicitationId === undefined) {
            return { action: "decline" } as const;
          }
          const action: AcpRegistryUrlAuthAction = {
            elicitationId,
            url,
            message: boundedText(request.message, MAX_DESCRIPTION_LENGTH),
          };
          yield* Ref.set(authActionRef, action);
          const accepted = yield* Option.match(runtimeCoordinator, {
            onNone: () => Effect.succeed(false),
            onSome: (coordinator) => coordinator.requestUrlAuthentication(input.instanceId, action),
          });
          return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
        }),
      );
      yield* runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        return update.sessionUpdate === "available_commands_update"
          ? Ref.set(
              commandsRef,
              normalizeAcpRegistryCommands(update.availableCommands, update._meta),
            ).pipe(Effect.andThen(Deferred.succeed(commandsAdvertised, undefined)), Effect.asVoid)
          : Effect.void;
      });
      const startResult = yield* Effect.result(runtime.start());
      if (Result.isFailure(startResult)) {
        return yield* acpRegistryProbeFailure(
          startResult.failure,
          yield* Ref.get(authMethodsRef),
          yield* Ref.get(authActionRef),
        );
      }
      const started = startResult.success;
      // Delete only the session created by this probe, before the runtime is closed.
      yield* Effect.addFinalizer(() =>
        runtime
          .deleteSession(started.sessionId)
          .pipe(Effect.interruptible, Effect.timeoutOption("2 seconds"), Effect.ignore),
      );
      yield* Deferred.await(commandsAdvertised).pipe(
        Effect.timeoutOption(COMMAND_ADVERTISEMENT_GRACE),
      );
      const commands = yield* Ref.get(commandsRef);
      return { runtime, resolved, started, commands };
    }).pipe(
      Effect.timeoutOrElse({
        duration: PROBE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: `This agent did not start within ${PROBE_TIMEOUT_SECONDS} seconds. It may still be installing. SSHCode checks again by itself.`,
            }),
          ),
      }),
      Effect.mapError((error) =>
        error._tag === "AcpRegistryOperationError" ? error : acpRegistryProbeFailure(error),
      ),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { runtime, resolved, started, commands } = yield* start;
        const result = (
          options: ReadonlyMap<string, ReadonlyArray<ProviderOptionDescriptor>>,
        ): AcpRegistryConfigurationProbeResult => ({
          probe: acpRegistryProbeResult(
            input.instanceId,
            started,
            resolved.agent?.icon ?? null,
            resolved.launcher ?? resolved.spawn,
            options,
          ),
          slashCommands: commands.slashCommands,
          skills: commands.skills,
        });
        // Vibe persists ACP option changes. Even switching back to the original
        // model can overwrite a concurrent user edit. The session already
        // advertises the catalog and the available thinking levels.
        if (resolved.vibeSession === true || input.settings.agentId.trim() === VIBE_AGENT_ID)
          return result(new Map());
        const onProgress = input.onProgress;
        const options = yield* readAcpRegistryModelOptions(
          runtime,
          started,
          input.settings.hiddenModelPrefixes,
          input.knownModels,
          {
            ...(input.readModelIds === undefined ? {} : { readModelIds: input.readModelIds }),
            ...(input.savedModelIds === undefined ? {} : { savedModelIds: input.savedModelIds }),
            probeWithoutInitialOptions:
              isRegistryAcpInstance(input.settings) && input.settings.agentId === "devin",
            ...(onProgress === undefined
              ? {}
              : { onProgress: (found) => onProgress(result(found)) }),
          },
        );
        return result(options);
      }),
    );
  },
);

const MANAGEMENT_TIMEOUT = Duration.seconds(60);

const makeAcpRegistryManagementRuntime = Effect.fn("AcpRegistryProbe.makeManagementRuntime")(
  function* (input: AcpRegistryManagementInput) {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const runtimeCoordinator = yield* Effect.serviceOption(
      AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
    );
    const resolved = yield* catalog
      .resolve(input.settings, input.cwd, stripAcpBridgeEnvironment(input.environment))
      .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError));
    const runtimeContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        spawn: unscopedAcpSpawn(resolved.spawn),
        cwd: input.cwd,
        clientCapabilities: {
          auth: { terminal: false },
          elicitation: { url: {} },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "t3-code-session-manager", version: "0.0.0" },
        authenticateOnAuthRequired: false,
        ...(input.settings.authMethodId ? { authMethodId: input.settings.authMethodId } : {}),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Layer.succeed(Crypto.Crypto, crypto),
          ),
        ),
      ),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
      Effect.provide(runtimeContext),
    );
    yield* runtime.handleElicitation((request) =>
      Effect.gen(function* () {
        if (
          request.mode !== "url" ||
          !("url" in request) ||
          !("elicitationId" in request) ||
          typeof request.url !== "string" ||
          typeof request.elicitationId !== "string"
        ) {
          return { action: "decline" } as const;
        }
        const url = normalizeAcpRegistryWebUrl(request.url);
        const elicitationId = boundedOpaqueValue(request.elicitationId, MAX_ID_LENGTH);
        if (url === undefined || elicitationId === undefined) {
          return { action: "decline" } as const;
        }
        const action: AcpRegistryUrlAuthAction = {
          elicitationId,
          url,
          message: boundedText(request.message, MAX_DESCRIPTION_LENGTH),
        };
        const accepted = yield* Option.match(runtimeCoordinator, {
          onNone: () => Effect.succeed(false),
          onSome: (coordinator) => coordinator.requestUrlAuthentication(input.instanceId, action),
        });
        return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
      }),
    );
    return runtime;
  },
);

function managementFailure(
  operation:
    | "list"
    | "delete"
    | "providers_list"
    | "providers_set"
    | "providers_disable"
    | "logout",
  error: EffectAcpErrors.AcpError | AcpRegistryOperationError,
): AcpRegistryOperationError {
  if (error._tag === "AcpRegistryOperationError") return error;
  if (error._tag === "AcpRequestError" && error.code === -32601) {
    if (operation === "list") {
      return new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "This agent has no list of its sessions.",
        cause: error,
      });
    }
    if (operation === "delete") {
      return new AcpRegistryOperationError({
        reason: "session_delete_unsupported",
        message: "This agent cannot delete its sessions.",
        cause: error,
      });
    }
    if (operation.startsWith("providers_")) {
      return new AcpRegistryOperationError({
        reason: "providers_unsupported",
        message: "This agent has no provider settings.",
        cause: error,
      });
    }
    return new AcpRegistryOperationError({
      reason: "logout_unsupported",
      message: "This agent cannot sign out from here. Sign out in its own program.",
      cause: error,
    });
  }
  const classified = acpRegistryProbeFailure(error);
  if (classified.reason === "authentication_failed") return classified;
  const failure =
    operation === "delete"
      ? {
          reason: "session_delete_failed" as const,
          message: "This session could not be deleted. Try again.",
        }
      : operation === "providers_list"
        ? {
            reason: "providers_list_failed" as const,
            message: "The providers of this agent could not be read. Try again.",
          }
        : operation === "providers_set" || operation === "providers_disable"
          ? {
              reason: "provider_configuration_failed" as const,
              message: "The provider settings of this agent could not be saved. Try again.",
            }
          : undefined;
  return failure === undefined
    ? classified
    : new AcpRegistryOperationError({ ...failure, cause: error });
}

export const listAcpRegistrySessions = Effect.fn("AcpRegistryProbe.listSessions")(
  function* (input: AcpRegistryManagementInput & { readonly cursor?: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    const initialized = yield* runtime.initialize();
    const listed = yield* runtime.listSessions(input.cursor);
    const sessions = listed.sessions.slice(0, 256).flatMap((session) => {
      const sessionId = boundedOpaqueValue(session.sessionId, 1_024);
      const cwd = boundedOpaqueValue(session.cwd, 4_096);
      if (sessionId === undefined || cwd === undefined) return [];
      return [
        {
          sessionId,
          cwd,
          additionalDirectories: (session.additionalDirectories ?? [])
            .flatMap((directory) => {
              const normalized = boundedOpaqueValue(directory, 4_096);
              return normalized === undefined ? [] : [normalized];
            })
            .slice(0, 32),
          title:
            session.title === undefined || session.title === null
              ? null
              : boundedText(session.title, 1_024) || null,
          updatedAt:
            session.updatedAt === undefined || session.updatedAt === null
              ? null
              : boundedText(session.updatedAt, 128) || null,
          importedThreadId: null,
        },
      ];
    });
    return AcpRegistryListSessionsResult.make({
      sessions,
      nextCursor:
        listed.nextCursor === undefined || listed.nextCursor === null
          ? null
          : boundedText(listed.nextCursor, 2_048) || null,
      canLoad: initialized.agentCapabilities?.loadSession === true,
      canResume: initialized.agentCapabilities?.sessionCapabilities?.resume != null,
      canDelete: initialized.agentCapabilities?.sessionCapabilities?.delete != null,
    });
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The agent took too long to list its sessions. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("list", error)),
    ),
);

export const deleteAcpRegistrySession = Effect.fn("AcpRegistryProbe.deleteSession")(
  function* (input: AcpRegistryManagementInput & { readonly sessionId: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.deleteSession(input.sessionId);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "The agent took too long to delete this session. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("delete", error)),
    ),
);

export const listAcpRegistryProviders = Effect.fn("AcpRegistryProbe.listProviders")(
  function* (input: AcpRegistryManagementInput) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    const listed = yield* runtime.listProviders;
    return AcpRegistryListProvidersResult.make({
      providers: listed.providers.slice(0, 64).flatMap((provider) => {
        const providerId = boundedOpaqueValue(provider.providerId, 256);
        if (providerId === undefined) return [];
        const supported = provider.supported
          .flatMap((protocol) => {
            const value = boundedOpaqueValue(protocol, 64);
            return value === undefined ? [] : [value];
          })
          .slice(0, 16);
        const current = provider.current;
        const currentApiType =
          current == null ? undefined : boundedOpaqueValue(current.apiType, 64);
        const currentBaseUrl =
          current == null ? undefined : normalizeAcpRegistryWebUrl(current.baseUrl);
        return [
          {
            providerId,
            supported,
            required: provider.required,
            current:
              currentApiType === undefined || currentBaseUrl === undefined
                ? null
                : { apiType: currentApiType, baseUrl: currentBaseUrl },
          },
        ];
      }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "providers_list_failed",
              message: "The agent took too long to list its providers. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_list", error)),
    ),
);

export const setAcpRegistryProvider = Effect.fn("AcpRegistryProbe.setProvider")(
  function* (input: AcpRegistryManagementInput & EffectAcpSchema.SetProviderRequest) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.setProvider({
      providerId: input.providerId,
      apiType: input.apiType,
      baseUrl: input.baseUrl,
      ...(input.headers === undefined ? {} : { headers: input.headers }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "The agent took too long to save its provider settings. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_set", error)),
    ),
);

export const disableAcpRegistryProvider = Effect.fn("AcpRegistryProbe.disableProvider")(
  function* (input: AcpRegistryManagementInput & { readonly providerId: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.disableProvider(input.providerId);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "The agent took too long to turn off this provider. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_disable", error)),
    ),
);

export const logoutAcpRegistry = Effect.fn("AcpRegistryProbe.logout")(
  function* (input: AcpRegistryManagementInput) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.logout;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The agent took too long to sign out. Try again.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("logout", error)),
    ),
);
