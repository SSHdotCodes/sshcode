import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { GrokSettings } from "../settings.ts";
import type * as EffectAcpSchema from "effect-acp/compat";
import { agentInstallCommand } from "@t3tools/shared/agentInstallCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createModelCapabilities, reportedContextWindow } from "@t3tools/shared/model";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  GROK_AUTH_METHOD_CACHED_TOKEN,
  GROK_DEFAULT_MODEL_SLUG,
  GROK_SUPPORTED_RUNTIME_MODES,
  grokFastVariantBase,
  grokFastVariants,
  isValidGrokReasoningEffortToken,
  makeGrokAcpRuntime,
  resolveGrokAcpBaseModelId,
} from "./acpSupport.ts";
import { sessionModelStateFromInitialize } from "@t3tools/provider-acp/server/runtimeModel";
import { discoverGrokSkills } from "./skills.ts";
import { grokProbeEnvironment, runGrokCliCommand } from "./probeEnvironment.ts";

const GROK_PRESENTATION = {
  displayName: "Grok",
  supportsConversationRollback: false,
  showInteractionModeToggle: true,
  supportedRuntimeModes: GROK_SUPPORTED_RUNTIME_MODES,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const VERSION_PROBE_TIMEOUT_MS = 10_000;
// Grok answers initialize after loading settings, discovering skills, and starting
// file watchers. CLI 1.0.52 measured 9-14s from a home directory.
// Measured 11-25: the ACP initialize probe takes 8-17 s on a busy Mac and timed out at 20 s,
// which drops the reasoning and Fast mode options until the next probe. It runs in the
// background with the plain model list as a fallback, so a longer wait costs nothing visible.
const GROK_ACP_INITIALIZE_TIMEOUT_MS = 45_000;
const GROK_API_KEY_ENV = "XAI_API_KEY";

const GROK_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: GROK_DEFAULT_MODEL_SLUG,
    name: "Grok Build",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];

export function buildInitialGrokProviderSnapshot(
  grokSettings: GrokSettings,
): Effect.Effect<ServerProviderDraft> {
  return Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = grokModelsFromSettings(grokSettings.customModels);

    if (!grokSettings.enabled) {
      return buildServerProvider({
        presentation: GROK_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Grok is disabled in SSHCode settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking Grok CLI availability...",
      },
    });
  });
}

function grokModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  builtInModels: ReadonlyArray<ServerProviderModel> = GROK_BUILT_IN_MODELS,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(builtInModels, customModels ?? [], EMPTY_CAPABILITIES);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const GROK_EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export function grokReasoningOptionsFromModel(model: EffectAcpSchema.ModelInfo): {
  readonly options: ReadonlyArray<{
    value: string;
    label: string;
    description?: string;
    isDefault?: boolean;
  }>;
  readonly currentValue: string | undefined;
} {
  const meta = model._meta;
  if (!meta || meta.supportsReasoningEffort === false) {
    return { options: [], currentValue: undefined };
  }

  const currentEffort = nonEmptyString(meta.reasoningEffort);
  const advertisedOptions = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : [];
  const seen = new Set<string>();
  const options: Array<{
    value: string;
    label: string;
    description?: string;
    advertisedDefault: boolean;
  }> = [];

  for (const entry of advertisedOptions) {
    if (!isRecord(entry)) {
      continue;
    }
    const rawValue = nonEmptyString(entry.value);
    const rawId = nonEmptyString(entry.id);
    const value =
      rawValue && isValidGrokReasoningEffortToken(rawValue)
        ? rawValue
        : rawId && isValidGrokReasoningEffortToken(rawId)
          ? rawId
          : undefined;
    if (value === undefined || seen.has(value)) {
      continue;
    }
    seen.add(value);
    const description = nonEmptyString(entry.description);
    options.push({
      value,
      label: nonEmptyString(entry.label) ?? value,
      ...(description ? { description } : {}),
      advertisedDefault: entry.default === true || entry.isDefault === true,
    });
  }

  const currentValue =
    currentEffort && options.some((option) => option.value === currentEffort)
      ? currentEffort
      : undefined;
  const advertisedDefaults = options.filter((option) => option.advertisedDefault);
  const selectedDefault =
    advertisedDefaults.find((option) => option.value === currentValue)?.value ??
    advertisedDefaults[0]?.value;
  // Grok advertises its strongest level first; pickers and effort bars read lowest to highest.
  const rank = (option: { value: string }) => GROK_EFFORT_RANK.indexOf(option.value);
  if (options.every((option) => rank(option) >= 0)) {
    options.sort((left, right) => rank(left) - rank(right));
  }
  return {
    options: options.map(({ value, label, description }) => ({
      value,
      label,
      ...(description ? { description } : {}),
      ...(value === selectedDefault ? { isDefault: true } : {}),
    })),
    currentValue: currentValue ?? selectedDefault,
  };
}

/** Grok's Fast mode: the model's fast variant, the same model served faster at a higher price. */
function grokFastModeDescriptor(on: boolean) {
  return {
    id: "fastMode",
    label: "Fast mode",
    description: "Runs the fast variant: quicker replies at twice the price.",
    type: "boolean" as const,
    currentValue: on,
  };
}

/**
 * `fastMode` is set when the model has a fast variant: true when the session runs that variant.
 */
export function buildGrokModelCapabilities(
  model: EffectAcpSchema.ModelInfo,
  fastMode?: boolean,
): ModelCapabilities {
  const reasoning = grokReasoningOptionsFromModel(model);
  const fast = fastMode === undefined ? [] : [grokFastModeDescriptor(fastMode)];
  const contextWindow = reportedContextWindow(model);
  return reasoning.options.length > 0 || fast.length > 0 || contextWindow !== undefined
    ? createModelCapabilities({
        contextWindow,
        optionDescriptors: [
          ...(reasoning.options.length > 0
            ? [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select" as const,
                  options: reasoning.options.map((option) => ({
                    id: option.value,
                    label: option.label,
                    ...(option.description ? { description: option.description } : {}),
                    ...(option.isDefault ? { isDefault: true } : {}),
                  })),
                  ...(reasoning.currentValue ? { currentValue: reasoning.currentValue } : {}),
                },
              ]
            : []),
          ...fast,
        ],
      })
    : EMPTY_CAPABILITIES;
}

/** Models advertised by the ACP agent, with the session's current model marked as default. */
export function buildGrokModelsFromSessionModelState(
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!modelState || modelState.availableModels.length === 0) {
    return [];
  }
  const currentModelId = modelState.currentModelId.trim();
  const offered = new Set(modelState.availableModels.map((model) => model.modelId.trim()));
  // A fast variant is a Fast mode switch on its model, not a model of its own.
  const fastVariants = grokFastVariants(offered);
  const seen = new Set<string>();
  return modelState.availableModels.flatMap((model): ServerProviderModel[] => {
    const modelId = model.modelId.trim();
    const slug = resolveGrokAcpBaseModelId(model.modelId);
    if (!slug || seen.has(slug) || grokFastVariantBase(modelId, offered) !== undefined) {
      return [];
    }
    seen.add(slug);
    const fastVariant = fastVariants.get(modelId);
    return [
      {
        slug,
        name: model.name.trim() || slug,
        isCustom: false,
        ...(modelId === currentModelId ||
        (fastVariant !== undefined && fastVariant === currentModelId)
          ? { isDefault: true }
          : {}),
        capabilities: buildGrokModelCapabilities(
          model,
          fastVariant === undefined ? undefined : currentModelId === fastVariant,
        ),
      },
    ];
  });
}

export interface GrokModelsCliOutput {
  /** True or false when the CLI printed a login line, null when it printed neither. */
  readonly authenticated: boolean | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/**
 * Parses `grok models`. The command exits 0 whether or not the user is logged in, so the
 * text is the only signal. Current output looks like:
 *
 *     You are logged in with grok.com.
 *     Default model: grok-4.6
 *     Available models:
 *       * grok-4.6 (default)
 *       - grok-4.5
 */
export function parseGrokModelsCliOutput(output: string): GrokModelsCliOutput {
  const authenticated = /you are logged in/i.test(output)
    ? true
    : /not authenticated|not logged in/i.test(output)
      ? false
      : null;

  const bullets = output.split(/\r?\n/).flatMap((line) => {
    const bullet = line.match(/^\s*[*-]\s+(\S+)(.*)$/);
    return bullet?.[1]
      ? [
          {
            slug: resolveGrokAcpBaseModelId(bullet[1]),
            isDefault: /\(default\)/i.test(bullet[2] ?? ""),
          },
        ]
      : [];
  });
  const offered = new Set(bullets.map((bullet) => bullet.slug));
  // A fast variant is a Fast mode switch on its model, not a model of its own.
  // These rows carry no options: the registry then keeps the options (reasoning, Fast mode)
  // the last ACP probe read, which this list knows nothing about.
  const fastVariants = grokFastVariants(offered);
  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const { slug, isDefault } of bullets) {
    if (seen.has(slug) || grokFastVariantBase(slug, offered) !== undefined) {
      continue;
    }
    seen.add(slug);
    const fastVariant = fastVariants.get(slug);
    const runsFast = bullets.some((bullet) => bullet.isDefault && bullet.slug === fastVariant);
    models.push({
      slug,
      name: displayNameFromGrokModelSlug(slug),
      isCustom: false,
      ...(isDefault || runsFast ? { isDefault: true } : {}),
      capabilities: EMPTY_CAPABILITIES,
    });
  }
  return { authenticated, models };
}

function displayNameFromGrokModelSlug(slug: string): string {
  return slug
    .split(/[-_]/g)
    .map((part) => (part.toLowerCase() === "grok" ? "Grok" : part))
    .join(" ");
}

const decodeAvailableCommands = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeAvailableCommand = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    description: Schema.String,
    input: Schema.optional(Schema.NullOr(Schema.Struct({ hint: Schema.String }))),
  }),
);

/** Grok 2 names these only once a chat is open. */
const GROK_BUILD_2_CHAT_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [
  {
    name: "goal",
    description: "Set a goal that Grok works on until it is met",
    input: { hint: "<objective> | status | pause | resume" },
  },
  {
    name: "deep-research",
    description:
      "Research with bounded parallel agents, cross-check evidence, and write a cited report",
    input: { hint: "<query>" },
  },
  {
    name: "workflow",
    description: "Launch a saved workflow, list runs, or manage a run",
    input: { hint: "<name> [args] | runs | resume|stop [name]" },
  },
];

export function grokSlashCommandsFromInitialize(
  initialized: EffectAcpSchema.InitializeResponse,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commands = decodeAvailableCommands(initialized._meta?.availableCommands);
  const version = initialized._meta?.agentVersion;
  const isGrok2 = typeof version === "string" && parseInt(version, 10) >= 2;
  const byName = new Map<string, ServerProviderSlashCommand>(
    [COMPACT_SLASH_COMMAND, ...(isGrok2 ? GROK_BUILD_2_CHAT_COMMANDS : [])].map((command) => [
      command.name,
      command,
    ]),
  );
  for (const entry of Option.getOrElse(commands, () => [])) {
    const decoded = decodeAvailableCommand(entry);
    if (Option.isNone(decoded)) continue;
    const command = decoded.value;
    const name = command.name.trim();
    // Permission changes must go through T3 so the client and provider agree.
    if (!name || name.toLowerCase() === "always-approve") continue;
    // Grok advertises /context, but its ACP handler completes without emitting output.
    if (name.toLowerCase() === "context") continue;
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    byName.set(name, {
      name,
      ...(description ? { description } : {}),
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return [...byName.values()];
}

/**
 * Reads model and command metadata from `initialize._meta`. This never calls `authenticate`
 * or `session/new`, so it cannot open a browser login or boot the workspace's MCP servers.
 */
const discoverGrokMetadataViaAcpInitialize = (
  grokSettings: GrokSettings,
  environment: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    // Grok watches its workspace during initialize. A machine-wide probe can otherwise
    // spend its entire timeout indexing the desktop server's home directory.
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-grok-probe-" });
    const path = yield* Path.Path;
    const { binaryPath } = grokSettings;
    const acp = yield* makeGrokAcpRuntime({
      grokSettings: {
        binaryPath:
          path.basename(binaryPath) === binaryPath ? binaryPath : path.resolve(binaryPath),
      },
      environment,
      cwd,
      clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
    });
    const initialized = yield* acp.initialize();
    return {
      hasCachedLogin: initialized.authMethods?.some(
        (method) => method.id === GROK_AUTH_METHOD_CACHED_TOKEN,
      ),
      models: buildGrokModelsFromSessionModelState(sessionModelStateFromInitialize(initialized)),
      slashCommands: grokSlashCommandsFromInitialize(initialized),
    };
  }).pipe(Effect.scoped);

export const checkGrokProviderStatus = Effect.fn("checkGrokProviderStatus")(function* (
  grokSettings: GrokSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = grokModelsFromSettings(grokSettings.customModels);

  if (!grokSettings.enabled) {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok is disabled in SSHCode settings.",
      },
    });
  }

  const probeEnvironment = grokProbeEnvironment(environment);

  const versionResult = yield* runGrokCliCommand(
    grokSettings,
    ["--version"],
    probeEnvironment,
  ).pipe(Effect.timeoutOption(VERSION_PROBE_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Grok CLI health check failed.", {
      errorTag: error._tag,
    });
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? grokSettings.binaryPath === "grok"
            ? `Grok is not installed on this computer. In a terminal here, run \`${agentInstallCommand("grok", (yield* HostProcess.Platform) === "win32")}\`, then refresh.`
            : `Could not find Grok at \`${grokSettings.binaryPath}\`. Check its binary path in Settings › Providers.`
          : "Grok could not be started. Check its path in Settings › Providers.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        refreshing: true,
        message: "Grok is installed, but `grok --version` took too long to answer.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    yield* Effect.logWarning("Grok CLI version probe exited with a non-zero status.", {
      exitCode: versionOutput.code,
      stdoutLength: versionOutput.stdout.length,
      stderrLength: versionOutput.stderr.length,
    });
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Grok is installed, but it did not start. Run it in a terminal to see why.",
      },
    });
  }

  const probeGrokModels = Effect.gen(function* () {
    const modelsResult = yield* runGrokCliCommand(grokSettings, ["models"], probeEnvironment).pipe(
      Effect.timeoutOption(AUTH_PROBE_TIMEOUT_MS),
      Effect.result,
    );
    // Only a clean exit is parsed. Failed invocations print help or error text that
    // must not be read as model slugs or as a login verdict.
    const modelsOutput =
      Result.isSuccess(modelsResult) &&
      Option.isSome(modelsResult.success) &&
      modelsResult.success.value.code === 0
        ? modelsResult.success.value
        : undefined;
    const cliModels: GrokModelsCliOutput = modelsOutput
      ? parseGrokModelsCliOutput(`${modelsOutput.stdout}\n${modelsOutput.stderr}`)
      : { authenticated: null, models: [] };
    if (!modelsOutput) {
      yield* Effect.logWarning("Grok CLI model listing failed or timed out.", {
        errorTag: Result.isFailure(modelsResult)
          ? modelsResult.failure._tag
          : Option.isNone(modelsResult.success)
            ? "Timeout"
            : `ExitCode${modelsResult.success.value.code}`,
      });
    }

    return cliModels;
  });
  // The CLI's login and model list, file-backed skills, and ACP metadata have independent
  // deadlines. A slow initialize should not start after both other reads have finished.
  const { firstModels, skills, acpExit } = yield* Effect.all(
    {
      firstModels: probeGrokModels,
      skills: discoverGrokSkills(grokSettings, environment, cwd).pipe(
        Effect.tapError((cause) => Effect.logDebug("Grok skill discovery failed.", { cause })),
        Effect.orElseSucceed(() => []),
      ),
      acpExit: discoverGrokMetadataViaAcpInitialize(grokSettings, probeEnvironment).pipe(
        Effect.timeoutOption(GROK_ACP_INITIALIZE_TIMEOUT_MS),
        Effect.exit,
      ),
    },
    { concurrency: "unbounded" },
  );
  let cliModels = firstModels;
  const acpMetadata = Exit.isSuccess(acpExit) ? Option.getOrUndefined(acpExit.value) : undefined;
  // Grok can print "logged out" and then refresh its login before the process exits.
  if (
    firstModels.authenticated === false &&
    !acpMetadata?.hasCachedLogin &&
    !environment[GROK_API_KEY_ENV]?.trim()
  ) {
    const recheck = yield* probeGrokModels;
    if (recheck.authenticated !== null) cliModels = recheck;
  }
  // The agent that will run the chat advertises cached_token only when it sees
  // a cached login. Use that signal even if the separate model listing reports signed out.
  const auth: ServerProviderAuth = environment[GROK_API_KEY_ENV]?.trim()
    ? { status: "authenticated", type: "api_key", label: "xAI API key" }
    : acpMetadata?.hasCachedLogin || cliModels.authenticated === true
      ? { status: "authenticated", type: "cached_token", label: "Grok account" }
      : cliModels.authenticated === false
        ? { status: "unauthenticated" }
        : { status: "unknown" };

  const acpModels = acpMetadata?.models ?? [];
  const acpFailed = Exit.isFailure(acpExit) || Option.isNone(acpExit.value);
  if (acpFailed) {
    yield* Effect.logWarning("Grok ACP initialize probe failed or timed out.", {
      errorTag: Exit.isFailure(acpExit) ? causeErrorTag(acpExit.cause) : "Timeout",
    });
  }

  const discoveredModels = acpModels.length > 0 ? acpModels : cliModels.models;
  const models =
    discoveredModels.length > 0
      ? grokModelsFromSettings(grokSettings.customModels, discoveredModels)
      : fallbackModels;

  if (auth.status === "unauthenticated") {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models,
      skills,
      probe: {
        installed: true,
        version,
        status: "error",
        auth,
        message:
          "Grok is signed out. In a terminal on this computer, run `grok login`, then refresh.",
      },
    });
  }

  // A ready inventory replaces the previous one, so fallback models are never authoritative.
  const incompleteMessage = acpFailed
    ? "Grok is installed, but it did not list its models. Some may be missing."
    : discoveredModels.length === 0
      ? "Grok CLI did not list any models. Model options may be incomplete."
      : undefined;
  return buildServerProvider({
    presentation: GROK_PRESENTATION,
    enabled: grokSettings.enabled,
    checkedAt,
    models,
    skills,
    slashCommands: acpMetadata?.slashCommands ?? [COMPACT_SLASH_COMMAND],
    probe: {
      installed: true,
      version,
      status: incompleteMessage ? "warning" : "ready",
      auth,
      ...(incompleteMessage ? { refreshing: true, message: incompleteMessage } : {}),
    },
  });
});

export const enrichGrokSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;

  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Grok version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
