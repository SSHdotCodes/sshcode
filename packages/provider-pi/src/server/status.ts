/**
 * PiProvider — snapshot/probe layer for the Pi coding agent.
 *
 * Health is probed with `pi --version`. Models, the user's default model, and
 * the user's commands (extension slash commands, prompt templates, skills)
 * are discovered through a short-lived ephemeral RPC session
 * (`pi --mode rpc --no-session`), so everything the user configured in
 * `~/.pi/agent` — custom providers, models.json entries, extensions, skills —
 * shows up in T3 without any hardcoded catalog.
 */
import {
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { PI_FLAVOR, STEP_CODE_FLAVOR, stepCodeQuietEnvironment, type PiFlavor } from "./flavor.ts";
import type { PiSettings } from "../settings.ts";
import { checkStepCodeAuth } from "./stepCodeAccount.ts";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import {
  makePiRpcConnection,
  PiRpcError,
  PiRpcTimeoutError,
  piRecordField as recordField,
  piRecordString as recordString,
} from "./rpc.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  EMPTY_PI_MODEL_CAPABILITIES,
  thinkingCapabilitiesForPiModel,
} from "./thinkingCapabilities.ts";
import {
  parsePiDiscoveredCommands,
  withPiBuiltinSlashCommands,
  type PiDiscoveredCommands,
} from "./commands.ts";

const PI_PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  // The adapter reports context usage from Pi's streaming usage while a
  // turn runs, so clients can reserve the meter before the first settle.
  reportsContextWindow: true,
  requiresNewThreadForModelChange: false,
} as const;

const providerPresentation = (flavor: PiFlavor) =>
  flavor === STEP_CODE_FLAVOR
    ? {
        ...PI_PRESENTATION,
        displayName: flavor.label,
        showInteractionModeToggle: true,
        supportedRuntimeModes: [
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ] as const,
      }
    : PI_PRESENTATION;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PI_RPC_DISCOVERY_TIMEOUT_MS = 15_000;
/**
 * get_entries arrived in 0.80.3 and agent_settled landed in source at 0.80.4.
 * Version 0.80.5 was the first published package containing both hooks. T3
 * needs them for rollback boundaries and reliable turn terminalization.
 */
export const MINIMUM_PI_VERSION = "0.80.5";

/** Deferring to the user's own settings.json default model. */
const PI_DEFAULT_MODEL: ServerProviderModel = {
  slug: "default",
  name: "Pi default",
  isCustom: false,
  capabilities: EMPTY_PI_MODEL_CAPABILITIES,
};

interface PiDiscovery extends PiDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly authenticated: boolean;
}

function piModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
  flavor: PiFlavor = PI_FLAVOR,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    [{ ...PI_DEFAULT_MODEL, name: `${flavor.label} default` }, ...discovered],
    customModels ?? [],
    EMPTY_PI_MODEL_CAPABILITIES,
  );
}

/** Step Code reports each model's id as its name: "step-3.5-flash-2603" reads "Step 3.5 Flash 2603". */
export function stepModelName(id: string): string | undefined {
  const step = /^step-(\d+(?:\.\d+)?)(?:-(flash|preview))?(?:-(\d{4}))?$/i.exec(id);
  if (!step) return undefined;
  const [, version, tier, date] = step;
  return [
    "Step",
    version,
    tier === undefined ? undefined : `${tier[0]!.toUpperCase()}${tier.slice(1).toLowerCase()}`,
    date,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
}

function parseDiscoveredModels(
  data: unknown,
  state: unknown,
): Result.Result<ReadonlyArray<ServerProviderModel>, PiRpcError> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new PiRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const seen = new Set<string>();
  const parsed: Array<ServerProviderModel> = [];
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new PiRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const reported = recordString(model, "name");
    parsed.push({
      slug,
      name:
        (reported === undefined || reported === id ? stepModelName(id) : undefined) ??
        reported ??
        slug,
      subProvider: provider,
      isCustom: false,
      capabilities: thinkingCapabilitiesForPiModel(
        model,
        provider === activeProvider && id === activeModelId
          ? recordString(state, "thinkingLevel")
          : undefined,
      ),
    });
  }
  return Result.succeed(parsed);
}

const makePiDiscoveryConnection = Effect.fnUntraced(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd: string | undefined,
  flavor: PiFlavor,
) {
  const launch = buildPiRpcLaunch({
    flavor,
    launchArgs,
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    ephemeral: true,
  });
  const connection = yield* makePiRpcConnection({
    command: piSettings.binaryPath || flavor.command,
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  return connection;
});

// A failed response echoes Pi's own `command` field as the operation, so log only names we sent.
const PI_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "get_state",
  "get_available_models",
  "get_commands",
]);

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

const readPiInventory = Effect.fn("PiProviderStatus.readPiInventory")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd: string | undefined,
  flavor: PiFlavor,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    flavor,
  );
  const stateData = yield* connection.request({ type: "get_state" });
  const modelsData = yield* connection.request({ type: "get_available_models" });
  const commandsData = yield* connection
    .request({ type: "get_commands" })
    .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

const discoverPiViaRpc = (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd: string | undefined,
  flavor: PiFlavor,
) =>
  Effect.gen(function* () {
    const { stateData, modelsData, commandsData } = yield* readPiInventory(
      piSettings,
      environment,
      launchArgs,
      cwd,
      flavor,
    ).pipe(
      // Pi's RPC mode reads stdin only after session_start, so a startup dialog (an MCP adapter asking
      // to approve a project server) can never be answered and Pi exits. Retry declining project trust
      // unless the user chose a trust mode, so trusted projects keep their project-local models.
      Effect.catchIf(
        (error) =>
          error._tag === "PiRpcError" &&
          (error.operation === "read" || error.operation === "exit") &&
          !launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg)),
        () =>
          readPiInventory(piSettings, environment, [...launchArgs, "--no-approve"], cwd, flavor),
      ),
    );
    const discoveredModels = yield* Effect.fromResult(parseDiscoveredModels(modelsData, stateData));
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return {
      models: discoveredModels,
      slashCommands: withPiBuiltinSlashCommands(slashCommands),
      skills,
      authenticated: discoveredModels.length > 0,
    } satisfies PiDiscovery;
  }).pipe(Effect.scoped);

/** Probe the full command catalog Pi exposes in a workspace without changing machine health. */
export const discoverPiCommandsForCwd = Effect.fn("discoverPiCommandsForCwd")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    cwd: string,
    flavor: PiFlavor = PI_FLAVOR,
  ) {
    const launchArgs = resolvePiLaunchArgs(piSettings.launchArgs, flavor);
    if (!launchArgs.ok) {
      return yield* new PiRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const connection = yield* makePiDiscoveryConnection(
      piSettings,
      environment,
      launchArgs.args,
      cwd,
      flavor,
    );
    // A failed read must not replace a previously usable workspace catalog with an empty one.
    const commandsData = yield* connection.request({ type: "get_commands" });
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return { slashCommands: withPiBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: PI_RPC_DISCOVERY_TIMEOUT_MS,
    orElse: () =>
      Effect.fail(
        new PiRpcTimeoutError({ operation: "discovery", timeoutMs: PI_RPC_DISCOVERY_TIMEOUT_MS }),
      ),
  }),
);

const runPiVersionCommand = (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  flavor: PiFlavor,
  cwd: string | undefined,
) =>
  Effect.gen(function* () {
    const command = piSettings.binaryPath || flavor.command;
    const env = flavor === STEP_CODE_FLAVOR ? stepCodeQuietEnvironment(environment) : environment;
    const spawnCommand = yield* resolveSpawnCommand(
      command,
      flavor === STEP_CODE_FLAVOR ? ["--no-update-check", "--version"] : ["--version"],
      {
        env: environment,
      },
    );
    return yield* spawnAndCollect(
      command,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        ...(flavor === STEP_CODE_FLAVOR && cwd !== undefined ? { cwd } : {}),
        shell: spawnCommand.shell,
      }),
    );
  });

export function buildInitialPiProviderSnapshot(
  piSettings: PiSettings,
  flavor: PiFlavor = PI_FLAVOR,
): Effect.Effect<ServerProviderDraft> {
  return Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = piModelsFromSettings(piSettings.customModels, [], flavor);
    if (!piSettings.enabled) {
      return buildServerProvider({
        presentation: providerPresentation(flavor),
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: `${flavor.label} is disabled in SSHCode settings.`,
        },
      });
    }
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `Checking ${flavor.label} CLI availability...`,
      },
    });
  });
}

export const checkPiProviderStatus = Effect.fn("checkPiProviderStatus")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  flavor: PiFlavor = PI_FLAVOR,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const minimumVersion = flavor === STEP_CODE_FLAVOR ? "0.1.8" : MINIMUM_PI_VERSION;
  const fallbackModels = piModelsFromSettings(piSettings.customModels, [], flavor);

  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `${flavor.label} is disabled in SSHCode settings.`,
      },
    });
  }

  const versionResult = yield* runPiVersionCommand(piSettings, environment, flavor, cwd).pipe(
    Effect.timeoutOption(VERSION_PROBE_TIMEOUT_MS),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Pi CLI health check failed.", { errorTag: error._tag });
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? flavor === STEP_CODE_FLAVOR
            ? "Step Code CLI (`step`) was not found in ~/.stepcode/bin or on PATH."
            : "Pi CLI (`pi`) is not installed or not on PATH. Install with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`."
          : `${flavor.label} could not be started. Check its path in Settings › Providers.`,
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        refreshing: true,
        message: `${flavor.label} is installed, but \`${flavor.command} --version\` took too long to answer.`,
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: `${flavor.label} is installed, but it did not start. Run it in a terminal to see why.`,
      },
    });
  }

  if (version === null) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `SSHCode could not determine the ${flavor.label} version. ${flavor.label} ${minimumVersion} or newer is required.`,
      },
    });
  }

  if (compareSemverVersions(version, minimumVersion) < 0) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: `${flavor.label} ${version} is unsupported. Update to ${flavor.label} ${minimumVersion} or newer.`,
      },
    });
  }

  const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs, flavor);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const auth =
    flavor === STEP_CODE_FLAVOR
      ? yield* checkStepCodeAuth({
          binaryPath: piSettings.binaryPath || flavor.command,
          cwd,
          environment,
        })
      : undefined;

  const discoveryExit = yield* discoverPiViaRpc(
    piSettings,
    environment,
    resolvedLaunchArgs.args,
    cwd,
    flavor,
  ).pipe(Effect.timeoutOption(PI_RPC_DISCOVERY_TIMEOUT_MS), Effect.exit);
  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning("Pi RPC discovery failed.", {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && PI_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    const brokenExtension =
      Option.isSome(failure) && failure.value._tag === "PiRpcError"
        ? failure.value.brokenExtension
        : undefined;
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status:
          auth?.status === "unauthenticated" || brokenExtension !== undefined ? "warning" : "ready",
        auth: auth ?? { status: "unknown" },
        message:
          brokenExtension === undefined
            ? `${flavor.label} is available, but SSHCode could not refresh its models and commands. A chat tries again when it starts.`
            : `${flavor.label} cannot start: ${brokenExtension}.`,
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    return buildServerProvider({
      presentation: providerPresentation(flavor),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: auth?.status === "unauthenticated" ? "warning" : "ready",
        auth: auth ?? { status: "unknown" },
        refreshing: true,
        message: `${flavor.label} is available, but model and command discovery needs interactive input. The live session will handle it.`,
      },
    });
  }

  const discovery = discoveryExit.value.value;
  const authenticated =
    auth === undefined ? discovery.authenticated : auth.status === "authenticated";
  const models = piModelsFromSettings(piSettings.customModels, discovery.models, flavor);
  return buildServerProvider({
    presentation: providerPresentation(flavor),
    enabled: piSettings.enabled,
    checkedAt,
    models,
    slashCommands: discovery.slashCommands,
    skills: discovery.skills,
    probe: {
      installed: true,
      version,
      status: authenticated ? "ready" : "warning",
      auth: auth ?? {
        status: authenticated ? "authenticated" : "unauthenticated",
        type: flavor.kind,
      },
      ...(authenticated
        ? {}
        : {
            message:
              flavor === STEP_CODE_FLAVOR
                ? "Sign in with Step Code to use Step models."
                : "Pi has no usable models. Run `pi` in a terminal and use /login, or configure an API key in ~/.pi/agent.",
          }),
    },
  });
});

export const enrichPiSnapshot = (input: {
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
      Effect.logWarning("Pi version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
