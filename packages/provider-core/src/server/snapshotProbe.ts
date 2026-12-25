import type {
  CustomModelSetting,
  ProviderDriverKind,
  ModelCapabilities,
  RuntimeMode,
  ServerProvider,
  ServerProviderAuth,
  ServerProviderSkill,
  ServerProviderSlashCommand,
  ServerProviderModel,
  ServerProviderUpdateRequiredModel,
  ServerProviderState,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { createProviderVersionAdvisory } from "./maintenanceResolver.ts";
import { collectUint8StreamText } from "./collectStreamText.ts";

// Localized cmd.exe "not recognized" messages for a missing executable.
const WINDOWS_COMMAND_NOT_FOUND_PATTERNS = [
  /is not recognized as an internal or external command/i,
  /n.o . reconhecido como um comando interno/i,
  /non . riconosciuto come comando interno o esterno/i,
  /n.est pas reconnu en tant que commande interne/i,
  /no se reconoce como un comando interno o externo/i,
  /wird nicht als interner oder externer befehl/i,
] as const;

/** Whether a Windows exit means the command was not found rather than that it failed. */
export const isWindowsCommandNotFound = Effect.fn("isWindowsCommandNotFound")(function* (
  code: number | null,
  stderr: string,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") return false;
  if (code === 9009) return true;
  return WINDOWS_COMMAND_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(stderr));
});

export const DEFAULT_TIMEOUT_MS = 4_000;
// Auth status checks involve disk/network lookups and can be slow on first run (especially Windows)
export const AUTH_PROBE_TIMEOUT_MS = 10_000;

export const COMPACT_SLASH_COMMAND = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
} satisfies ServerProviderSlashCommand;

/** Claude Code's own `/btw`, opened as a side chat rather than sent to the thread. */
export const CLAUDE_BTW_SLASH_COMMAND = {
  name: "btw",
  description: "Ask a quick side question without interrupting the main conversation",
  input: { hint: "[question]" },
} satisfies ServerProviderSlashCommand;

/** Codex's own `/side`, opened as a side chat rather than sent to the thread. */
export const CODEX_SIDE_SLASH_COMMAND = {
  name: "side",
  description: "Start a side conversation in an ephemeral fork",
  input: { hint: "[question]" },
} satisfies ServerProviderSlashCommand;

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export class ProviderCommandNotFoundError extends Schema.TaggedError<ProviderCommandNotFoundError>()(
  "ProviderCommandNotFoundError",
  {
    binaryPath: Schema.String,
    exitCode: Schema.Number,
    stdoutLength: Schema.Number,
    stderrLength: Schema.Number,
  },
) {
  override get message(): string {
    return `Provider command ${this.binaryPath} was not found (exit code ${this.exitCode}).`;
  }
}

const isProviderCommandNotFoundError = Schema.is(ProviderCommandNotFoundError);

export interface ProviderProbeResult {
  readonly installed: boolean;
  readonly version: string | null;
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProviderAuth;
  readonly refreshing?: boolean;
  readonly message?: string;
  readonly usageLimits?: ServerProviderUsageLimits;
}

export interface ServerProviderPresentation {
  readonly displayName: string;
  readonly badgeLabel?: string;
  readonly showInteractionModeToggle?: boolean;
  readonly reportsContextWindow?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly requiresNewThreadForModelChange?: boolean;
  readonly supportsConversationRollback?: boolean;
}

export type ServerProviderDraft = Omit<ServerProvider, "instanceId" | "driver">;

export function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isCommandMissingCause(error: unknown): boolean {
  if (isProviderCommandNotFoundError(error)) return true;
  return error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound";
}

/**
 * Run a program and read all it prints. One that ignores the request to stop is killed a second
 * later: without that a caller's time limit waits for it for good.
 */
export const spawnAndCollect = (binaryPath: string, command: ChildProcess.StandardCommand) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        forceKillAfter: "1 second",
        ...command.options,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectStreamAsString(child.stdout),
        collectStreamAsString(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    );

    const result: CommandResult = { stdout, stderr, code: exitCode };
    if (yield* isWindowsCommandNotFound(exitCode, stderr)) {
      return yield* new ProviderCommandNotFoundError({
        binaryPath,
        exitCode,
        stdoutLength: stdout.length,
        stderrLength: stderr.length,
      });
    }
    return result;
  }).pipe(Effect.scoped);

/**
 * Return the first semantic version found in CLI output, or null. Accepts a
 * leading "v" (for example `opencode v2.0.3`).
 */
export function parseGenericCliVersion(output: string): string | null {
  // "opencode v2.0.3"-style output: the optional "v" has to be consumed first,
  // since "v2" itself contains no word boundary.
  const match = output.match(/\bv?(\d+\.\d+\.\d+)\b/);
  return match?.[1] ?? null;
}

/**
 * Append the user's custom models after the built-ins. A custom entry that
 * declares its own capabilities keeps them; one without options of its own
 * gets the driver's default ones. A named entry whose slug matches a built-in renames that
 * built-in instead (for example `{ "slug": "gpt-5.5", "name": "GPT" }` in
 * `settings.json`); other fields on such an entry are ignored.
 */
export function providerModelsFromSettings(
  builtInModels: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelSetting>,
  customModelCapabilities: ModelCapabilities | null,
): ReadonlyArray<ServerProviderModel> {
  const entries = readCustomModelEntries(customModels);
  if (entries.length === 0) return builtInModels;

  const nameOverrides = new Map(
    entries.filter((entry) => entry.name !== entry.slug).map((entry) => [entry.slug, entry.name]),
  );
  const resolvedBuiltInModels = builtInModels.map((model) => {
    const name = nameOverrides.get(model.slug);
    if (!name) return model;
    // The built-in short name would undo the override in compact UI.
    const { shortName: _shortName, ...rest } = model;
    return { ...rest, name };
  });
  const seen = new Set(resolvedBuiltInModels.map((model) => model.slug));
  const customEntries: ServerProviderModel[] = [];

  for (const entry of entries) {
    if (seen.has(entry.slug)) {
      continue;
    }
    seen.add(entry.slug);
    customEntries.push({
      slug: entry.slug,
      name: entry.name,
      isCustom: true,
      capabilities:
        entry.capabilities && !entry.capabilities.optionDescriptors
          ? {
              ...entry.capabilities,
              optionDescriptors: customModelCapabilities?.optionDescriptors ?? [],
            }
          : (entry.capabilities ?? customModelCapabilities),
    });
  }

  return [...resolvedBuiltInModels, ...customEntries];
}

export function buildSelectOptionDescriptor(input: {
  readonly id: string;
  readonly label: string;
  readonly options:
    | ReadonlyArray<{
        value: string;
        label: string;
        description?: string | undefined;
        isDefault?: boolean | undefined;
      }>
    | undefined;
  readonly description?: string;
  readonly promptInjectedValues?: ReadonlyArray<string>;
}) {
  const options = (input.options ?? []).map((option) => ({
    id: option.value,
    label: option.label,
    ...(option.description ? { description: option.description } : {}),
    ...(option.isDefault ? { isDefault: true } : {}),
  }));
  const currentValue = options.find((option) => option.isDefault)?.id;
  return {
    id: input.id,
    label: input.label,
    type: "select" as const,
    options,
    ...(currentValue ? { currentValue } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.promptInjectedValues && input.promptInjectedValues.length > 0
      ? { promptInjectedValues: [...input.promptInjectedValues] }
      : {}),
  };
}

export function buildBooleanOptionDescriptor(input: {
  readonly id: string;
  readonly label: string;
  readonly currentValue?: boolean;
  readonly description?: string;
  readonly trainsOnContent?: boolean;
}) {
  return {
    id: input.id,
    label: input.label,
    type: "boolean" as const,
    ...(input.description ? { description: input.description } : {}),
    ...(typeof input.currentValue === "boolean" ? { currentValue: input.currentValue } : {}),
    ...(input.trainsOnContent === true ? { trainsOnContent: true } : {}),
  };
}

export function buildServerProvider(input: {
  driver?: ProviderDriverKind;
  presentation: ServerProviderPresentation;
  enabled: boolean;
  checkedAt: string;
  models: ReadonlyArray<ServerProviderModel>;
  updateRequiredModels?: ReadonlyArray<ServerProviderUpdateRequiredModel>;
  slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  skills?: ReadonlyArray<ServerProviderSkill>;
  probe: ProviderProbeResult;
  nativeAutoCompactTokens?: ServerProvider["nativeAutoCompactTokens"];
  desktopPlugins?: ServerProvider["desktopPlugins"];
  homeInstructions?: ServerProvider["homeInstructions"];
}): ServerProviderDraft {
  const versionAdvisory = input.driver
    ? createProviderVersionAdvisory({
        driver: input.driver,
        currentVersion: input.probe.version,
        checkedAt: input.checkedAt,
      })
    : undefined;
  return {
    displayName: input.presentation.displayName,
    ...(input.desktopPlugins?.length ? { desktopPlugins: input.desktopPlugins } : {}),
    ...(input.nativeAutoCompactTokens === undefined
      ? {}
      : { nativeAutoCompactTokens: input.nativeAutoCompactTokens }),
    ...(input.homeInstructions === undefined ? {} : { homeInstructions: input.homeInstructions }),
    ...(typeof input.presentation.supportsConversationRollback === "boolean"
      ? { supportsConversationRollback: input.presentation.supportsConversationRollback }
      : {}),
    ...(input.presentation.badgeLabel ? { badgeLabel: input.presentation.badgeLabel } : {}),
    ...(typeof input.presentation.showInteractionModeToggle === "boolean"
      ? { showInteractionModeToggle: input.presentation.showInteractionModeToggle }
      : {}),
    ...(typeof input.presentation.reportsContextWindow === "boolean"
      ? { reportsContextWindow: input.presentation.reportsContextWindow }
      : {}),
    ...(input.presentation.supportedRuntimeModes === undefined
      ? {}
      : { supportedRuntimeModes: [...input.presentation.supportedRuntimeModes] }),
    ...(typeof input.presentation.requiresNewThreadForModelChange === "boolean"
      ? { requiresNewThreadForModelChange: input.presentation.requiresNewThreadForModelChange }
      : {}),
    enabled: input.enabled,
    installed: input.probe.installed,
    version: input.probe.version,
    status: input.enabled ? input.probe.status : "disabled",
    auth: input.probe.auth,
    checkedAt: input.checkedAt,
    ...(input.enabled && input.probe.refreshing ? { refreshing: true } : {}),
    ...(input.probe.message ? { message: input.probe.message } : {}),
    models: input.models,
    ...(input.updateRequiredModels?.length
      ? { updateRequiredModels: input.updateRequiredModels }
      : {}),
    slashCommands: [...(input.slashCommands ?? [])],
    skills: [...(input.skills ?? [])],
    ...(input.probe.usageLimits ? { usageLimits: input.probe.usageLimits } : {}),
    ...(versionAdvisory ? { versionAdvisory } : {}),
  };
}

export const collectStreamAsString = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  options?: { readonly maxBytes?: number | undefined },
): Effect.Effect<string, E> =>
  collectUint8StreamText({ stream, ...options }).pipe(Effect.map((collected) => collected.text));

/** Longest a stat-keyed provider probe is reused while its backing files look unchanged. */
export const PROVIDER_STAT_CACHE_MAX_AGE_MS = 5 * 60_000;

/**
 * Package installs pin mtimes and a freed inode is quickly reused, so a replaced
 * file of the same size can match on mtime, size and inode; its creation time
 * still differs.
 */
function formatStatInfo(info: FileSystem.File.Info): string {
  return [
    Option.getOrNull(info.mtime)?.getTime(),
    info.size,
    Option.getOrNull(info.ino),
    Option.getOrNull(info.birthtime)?.getTime(),
  ].join(":");
}

/**
 * Fingerprint of a resolved CLI executable (`realPath`, mtime, size, inode), or
 * `null` when the executable cannot be resolved or stat'd. Callers skip caching
 * on `null` so missing or synthetic binaries always run their probe.
 */
export const statBinaryFingerprint = (
  binaryPath: string,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string | null, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const resolved = yield* resolveCommandPath(binaryPath, env ? { env } : {});
    if (resolved === null) return null;
    const real = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
    const info = yield* fs.stat(resolved);
    return `${real}:${formatStatInfo(info)}`;
  }).pipe(Effect.orElseSucceed(() => null));

/**
 * Fingerprint of a fixed list of config/auth paths. Missing paths contribute a
 * stable marker so creating or deleting a file invalidates the cache on the
 * next read; unexpected stat errors return `null` so callers bypass the cache.
 */
export const statPathsFingerprint = (
  paths: ReadonlyArray<string>,
): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const parts: Array<string> = [];
    for (const filePath of paths) {
      const part = yield* fs.stat(filePath).pipe(
        Effect.map((info) => `E:${formatStatInfo(info)}`),
        Effect.catch((error) =>
          error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound"
            ? Effect.succeed("M")
            : Effect.fail(error),
        ),
      );
      parts.push(part);
    }
    return parts.join("|");
  }).pipe(Effect.orElseSucceed(() => null));
