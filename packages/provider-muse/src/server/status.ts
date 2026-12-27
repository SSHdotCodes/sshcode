import type { ServerProviderModel, ServerProviderSlashCommand } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import { discoverMuseModels, museModelCapabilities } from "./modelCatalog.ts";
import { isMuseSignedOut } from "./usageLimits.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  providerModelsFromSettings,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no native "accept edits" mode, so T3 offers only the two it maps
  // directly: :ask-me with promptUnmatched, and :unrestricted with allowAll.
  supportedRuntimeModes: ["approval-required", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();

export const withMuseSignInRequired = (provider: ServerProviderDraft): ServerProviderDraft => ({
  ...provider,
  status: "error",
  auth: { status: "unauthenticated", canLogout: false },
  setup: { canAuthenticate: true, canInstall: false },
  message: "Muse isn't signed in on this computer. Sign in from its card in Settings › Providers.",
});

const MUSE_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [
  COMPACT_SLASH_COMMAND,
  {
    name: "goal",
    description: "Set a goal Muse keeps working toward until it is done",
    input: { hint: "Objective, or pause, resume, clear" },
  },
];

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? MUSE_SLASH_COMMANDS : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in SSHCode settings.",
    },
  });
});

const checkMuseBinaryVersion = Effect.fn("checkMuseBinaryVersion")(function* (
  settings: MuseSettings,
  museEnvironment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(Effect.timeoutOption(DEFAULT_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return {
      ok: false as const,
      probe: {
        installed: !missing,
        version: null,
        status: "error" as const,
        auth: { status: "unknown" as const },
        message: missing
          ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this computer."
          : "Muse Code could not be started. Check its path in Settings › Providers.",
      },
    };
  }
  if (Option.isNone(versionResult.success)) {
    return {
      ok: false as const,
      probe: {
        installed: true,
        version: null,
        status: "error" as const,
        auth: { status: "unknown" as const },
        refreshing: true,
        message: "Muse Code is installed, but it took too long to say its version.",
      },
    };
  }
  const versionOutput = versionResult.success.value;
  const version = parseMuseVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
  if (versionOutput.code !== 0) {
    return {
      ok: false as const,
      probe: {
        installed: true,
        version,
        status: "error" as const,
        auth: { status: "unknown" as const },
        message: "Muse Code is installed, but it did not start. Run it in a terminal to see why.",
      },
    };
  }
  return { ok: true as const, version };
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  if (!settings.enabled) return yield* makePendingMuseProvider(settings);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  // The driver passes a prepared environment; direct callers get the host's without META_API_KEY.
  const museEnvironment = environment ?? makeMuseEnvironment();
  const snapshot = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      slashCommands: MUSE_SLASH_COMMANDS,
      probe,
    });
  const checked = yield* checkMuseBinaryVersion(settings, museEnvironment, cwd);
  if (!checked.ok) return snapshot(checked.probe);
  const { version } = checked;

  const catalog = yield* discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    Effect.timeoutOption(12_000),
    Effect.result,
  );
  const models = Result.isSuccess(catalog) ? Option.getOrUndefined(catalog.success) : undefined;
  if (!models?.length) {
    // A missing catalog alone could be an SDK, network, or installation failure.
    const signedOut = yield* Effect.gen(function* () {
      const spawn = yield* resolveSpawnCommand(settings.binaryPath, ["usage"], {
        env: museEnvironment,
      });
      const output = yield* spawnAndCollect(
        settings.binaryPath,
        ChildProcess.make(spawn.command, spawn.args, {
          env: museEnvironment,
          extendEnv: false,
          shell: spawn.shell,
          ...(cwd ? { cwd } : {}),
        }),
      );
      return isMuseSignedOut(output);
    }).pipe(
      Effect.timeout(DEFAULT_TIMEOUT_MS),
      Effect.orElseSucceed(() => false),
    );
    if (signedOut)
      return withMuseSignInRequired(
        snapshot({
          installed: true,
          version,
          status: "error",
          auth: { status: "unauthenticated" },
        }),
      );
  }
  if (models === undefined) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      ...(Result.isSuccess(catalog) ? { refreshing: true } : {}),
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this computer.",
    });
  }
  // MSP has no auth signal, and model/list answers from Muse's cache even when logged out.
  // Auth failures surface on the first turn instead.
  if (models.length > 0) {
    return snapshot(
      { installed: true, version, status: "ready", auth: { status: "unknown" } },
      models,
    );
  }
  // No models for this sign-in is the one signal Muse does give: seen with an API key whose
  // billing had lapsed, where every turn then failed. Saying so keeps agents from sending it work.
  return snapshot(
    {
      installed: true,
      version,
      status: "warning",
      auth: { status: "unauthenticated" },
      message:
        "Muse Code lists no models for this sign-in, so it cannot run work. Run `muse login` on this computer, or fix its API key's billing, and refresh its status.",
    },
    models,
  );
});
