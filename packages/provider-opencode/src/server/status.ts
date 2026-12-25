import {
  type ModelCapabilities,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { OpenCodeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";

import { agentInstallCommand } from "@t3tools/shared/agentInstallCommands";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities, reportedContextWindow } from "@t3tools/shared/model";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  nonEmptyTrimmed,
  PROVIDER_STAT_CACHE_MAX_AGE_MS,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { configuredOpenCodeEffort } from "./openCodeVariant.ts";
import type { ProbedOpenCode } from "./versionProbe.ts";
import { ServiceUnavailableError } from "@opencode/protocol/errors";
import type { Agent, ProviderListResponse } from "@opencode-ai/sdk/v2";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

const OPENCODE_PRESENTATION = {
  displayName: "OpenCode",
  showInteractionModeToggle: false,
} as const;

class OpenCodeProbeError extends Data.TaggedError("OpenCodeProbeError")<{
  readonly cause?: unknown;
  readonly detail: string;
}> {}

function normalizeProbeMessage(message: string): string | undefined {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (
    trimmed === "An error occurred in Effect.tryPromise" ||
    trimmed === "An error occurred in Effect.try"
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizedErrorMessage(cause: unknown): string | undefined {
  if (cause instanceof OpenCodeProbeError) {
    return normalizeProbeMessage(cause.detail);
  }

  if (!(cause instanceof Error)) {
    return undefined;
  }

  return normalizeProbeMessage(cause.message);
}

function formatOpenCodeProbeError(input: {
  readonly cause: unknown;
  readonly isExternalServer: boolean;
  readonly phase: "version" | "inventory";
  readonly serverUrl: string;
  readonly binaryPath: string;
  readonly platform: NodeJS.Platform;
}): { readonly installed: boolean; readonly message: string } {
  const detail = normalizedErrorMessage(input.cause);
  const lower = detail?.toLowerCase() ?? "";

  if (input.isExternalServer) {
    if (
      lower.includes("401") ||
      lower.includes("403") ||
      lower.includes("unauthorized") ||
      lower.includes("forbidden")
    ) {
      return {
        installed: true,
        message:
          "The OpenCode server did not accept the password. Check the server address and password.",
      };
    }

    if (
      lower.includes("econnrefused") ||
      lower.includes("enotfound") ||
      lower.includes("fetch failed") ||
      lower.includes("networkerror") ||
      lower.includes("timed out") ||
      lower.includes("timeout") ||
      lower.includes("took too long") ||
      lower.includes("socket hang up")
    ) {
      return {
        installed: true,
        message: `The OpenCode server did not answer at ${input.serverUrl}. Check that it is running and that the address is right.`,
      };
    }

    return {
      installed: true,
      message:
        detail ?? "SSHCode could not connect to the OpenCode server. Check that it is running.",
    };
  }

  // Once OpenCode said its version it is installed. What it prints afterwards can name any missing
  // file of its own: a plugin, a config, a model.
  if (input.phase === "version" && (lower.includes("enoent") || lower.includes("notfound"))) {
    return {
      installed: false,
      message:
        input.binaryPath === "opencode"
          ? `OpenCode is not installed on this computer. In a terminal here, run \`${agentInstallCommand("opencode", input.platform === "win32")}\`, then refresh.`
          : `Could not find OpenCode at \`${input.binaryPath}\`. Check its binary path in Settings › Providers.`,
    };
  }

  const mac = input.platform === "darwin";
  if (mac && lower.includes("quarantine")) {
    return {
      installed: true,
      message:
        "macOS does not let OpenCode start (quarantine). Run `xattr -d com.apple.quarantine $(which opencode)` to fix this.",
    };
  }

  if (mac && (lower.includes("invalid code signature") || lower.includes("corrupted"))) {
    return {
      installed: true,
      message:
        "macOS stopped OpenCode because its signature is not valid. The program may be damaged, so install OpenCode again.",
    };
  }

  // Its own sentence already says what failed.
  if (detail?.startsWith("OpenCode ")) return { installed: true, message: detail };

  const failureLabel =
    input.phase === "inventory"
      ? "OpenCode's models could not be loaded"
      : "OpenCode could not be started";
  return {
    installed: true,
    message: detail ? `${failureLabel}: ${detail}` : `${failureLabel}.`,
  };
}

function titleCaseSlug(value: string): string {
  const segments: Array<string> = [];
  for (const segment of value.split(/[-_/]+/)) {
    if (segment.length > 0) {
      segments.push(segment.charAt(0).toUpperCase() + segment.slice(1));
    }
  }
  return segments.join(" ");
}

function variantDescriptors(
  variants: ReadonlyArray<string>,
  configuredEffort: string | undefined,
  label = titleCaseSlug,
) {
  if (variants.length === 0) return [];
  const defaultVariant = variants.find((id) => id === configuredEffort);
  return [
    {
      id: "variant",
      label: "Reasoning",
      type: "select" as const,
      options: variants.map((id) => ({
        id,
        label: label(id),
        ...(id === defaultVariant ? { isDefault: true } : {}),
      })),
      ...(defaultVariant === undefined ? {} : { currentValue: defaultVariant }),
    },
  ];
}

function inferDefaultAgent(agents: ReadonlyArray<Agent>): string | undefined {
  return agents.find((agent) => agent.name === "build")?.name ?? agents[0]?.name ?? undefined;
}

const DEFAULT_OPENCODE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "agent",
      label: "Agent",
      type: "select",
      options: [
        { id: "build", label: "Build", isDefault: true },
        { id: "plan", label: "Plan" },
      ],
      currentValue: "build",
    },
  ],
});

/** An older server may leave out what a model reads; then nothing is claimed. */
function readsImages(model: {
  readonly capabilities?: { readonly input?: { readonly image?: unknown } };
}): boolean | undefined {
  const image = model.capabilities?.input?.image;
  return typeof image === "boolean" ? image : undefined;
}

function openCodeCapabilitiesForModel(input: {
  readonly model: ProviderListResponse["all"][number]["models"][string];
  readonly agents: ReadonlyArray<Agent>;
}): ModelCapabilities {
  const variantValues = Object.entries(input.model.variants ?? {})
    .filter(([, variant]) => variant.disabled !== true)
    .map(([id]) => id);
  const primaryAgents = input.agents.filter(
    (agent) => !agent.hidden && (agent.mode === "primary" || agent.mode === "all"),
  );
  const defaultAgent = inferDefaultAgent(primaryAgents);
  const agentOptions = primaryAgents.map((agent) =>
    defaultAgent === agent.name
      ? { id: agent.name, label: titleCaseSlug(agent.name), isDefault: true as const }
      : { id: agent.name, label: titleCaseSlug(agent.name) },
  );
  return createModelCapabilities({
    contextWindow: reportedContextWindow(input.model),
    optionDescriptors: [
      ...variantDescriptors(variantValues, configuredOpenCodeEffort(input.model.options)),
      ...(agentOptions.length > 0
        ? [
            {
              id: "agent",
              label: "Agent",
              type: "select" as const,
              options: agentOptions,
              ...(defaultAgent ? { currentValue: defaultAgent } : {}),
            },
          ]
        : []),
    ],
    // OpenCode's own catalogue says what a model reads; a lead choosing a
    // subagent for screenshots needs to know which ones cannot.
    imageInput: readsImages(input.model),
  });
}

/** Whether the instance lists this OpenCode provider's models (`onlyProviders`; "x-*" is a prefix). */
function listsProvider(settings: OpenCodeSettings, providerID: string): boolean {
  return (
    settings.onlyProviders.length === 0 ||
    settings.onlyProviders.some((entry) =>
      entry.endsWith("*") ? providerID.startsWith(entry.slice(0, -1)) : entry === providerID,
    )
  );
}

function flattenOpenCodeModels(
  input: OpenCodeRuntime.OpenCodeInventory,
  settings: OpenCodeSettings,
  outputLimits?: Map<string, number>,
): ReadonlyArray<ServerProviderModel> {
  const connected = new Set(input.providerList.connected);
  const models: Array<ServerProviderModel> = [];

  outputLimits?.clear();
  for (const provider of input.providerList.all) {
    if (!connected.has(provider.id) || !listsProvider(settings, provider.id)) {
      continue;
    }

    for (const model of Object.values(provider.models)) {
      const name = nonEmptyTrimmed(model.name);
      if (!name) {
        continue;
      }

      const subProvider = nonEmptyTrimmed(provider.name);
      const slug = `${provider.id}/${model.id}`;
      // 1.x reserves the entire output limit for compaction unless the
      // provider reports a separate input limit. Never exhaust the window.
      const limit = model.limit;
      if (
        outputLimits &&
        limit &&
        Number.isSafeInteger(limit.output) &&
        limit.output > 0 &&
        Number.isSafeInteger(limit.context) &&
        limit.output < limit.context &&
        limit.output <= limit.context - (limit.input ?? 0)
      ) {
        outputLimits.set(slug, limit.output);
      }
      models.push({
        slug,
        name,
        ...(subProvider ? { subProvider } : {}),
        isCustom: false,
        capabilities: openCodeCapabilitiesForModel({
          model,
          agents: input.agents,
        }),
      });
    }
  }

  return models.toSorted((left, right) => left.name.localeCompare(right.name));
}

function trimOptional(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function openCodeSkillsToServerProviderSkills(
  input: OpenCodeRuntime.OpenCodeInventory["skills"] | undefined,
): ReadonlyArray<ServerProviderSkill> {
  const skills: ServerProviderSkill[] = [];
  for (const skill of input ?? []) {
    const name = trimOptional(skill.name);
    const path = trimOptional(skill.location);
    if (!name || !path) {
      continue;
    }

    const description = trimOptional(skill.description);
    skills.push({
      name,
      path,
      enabled: true,
      ...(description ? { description, shortDescription: description } : {}),
    });
  }

  return skills.toSorted((left, right) => left.name.localeCompare(right.name));
}

export function openCodeCommandsToServerProviderSlashCommands(
  input: OpenCodeRuntime.OpenCodeInventory["commands"],
): ReadonlyArray<ServerProviderSlashCommand> {
  const commands: ServerProviderSlashCommand[] = [COMPACT_SLASH_COMMAND];
  const names = new Set([COMPACT_SLASH_COMMAND.name]);
  for (const command of input ?? []) {
    const name = trimOptional(command.name);
    if (!name || names.has(name) || command.source === "skill") continue;
    names.add(name);
    const description = trimOptional(command.description);
    const hint = trimOptional(command.hints.join(" "));
    commands.push({
      name,
      ...(description ? { description } : {}),
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return commands;
}

export const makePendingOpenCodeProvider = (
  openCodeSettings: OpenCodeSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = providerModelsFromSettings(
      [],
      openCodeSettings.customModels,
      DEFAULT_OPENCODE_MODEL_CAPABILITIES,
    );

    if (!openCodeSettings.enabled) {
      return buildServerProvider({
        presentation: OPENCODE_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message:
            openCodeSettings.serverUrl.trim().length > 0
              ? "OpenCode is disabled in SSHCode settings. A server URL is configured."
              : "OpenCode is disabled in SSHCode settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: OPENCODE_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "OpenCode has not been checked yet.",
      },
    });
  });

/** One model an OpenCode 2 server lists, as the status check reads it. */
export interface OpenCode2Model {
  readonly contextWindow?: number | undefined;
  readonly providerID: string;
  readonly id: string;
  readonly name: string;
  /**
   * Name of the provider the model belongs to, when the server names it. One
   * OpenCode instance fronts several: OpenCode Zen, OpenCode Go, and whatever
   * the user added themselves.
   */
  readonly providerName?: string;
  readonly variants: ReadonlyArray<{ readonly id: string }>;
  readonly defaultVariant?: string;
  /** Whether the server's catalogue lists images among what the model reads. */
  readonly imageInput?: boolean;
}

/**
 * One OpenCode instance fronts several providers, and their catalogues
 * overlap: OpenCode Zen and OpenCode Go both list Step 5 Preview Free. Naming
 * the sub-provider is what tells two such rows apart. The label only earns its
 * place when it adds to the instance name the row already shows, which is why a
 * provider called plain "OpenCode" keeps none, and the id stands in while the
 * server has not named its providers yet.
 */
function subProviderLabelFor(input: {
  readonly providerID: string;
  readonly providerName?: string;
}): string | undefined {
  const label = nonEmptyTrimmed(input.providerName) ?? input.providerID;
  return label.toLowerCase() === OPENCODE_PRESENTATION.displayName.toLowerCase()
    ? undefined
    : label;
}

/** What a status check gets from the loader. */
export interface OpenCode2ModelList {
  readonly models: ReadonlyArray<OpenCode2Model>;
  /**
   * False when this read did not produce `models`: the server was too slow or
   * failed, and the list is the last one it gave (empty if it never gave one).
   */
  readonly fresh: boolean;
}

/**
 * How long a server gets to give its first answer. A local instance starts a
 * fresh server for each status check, and on a busy machine that start alone
 * takes far longer than the few seconds an idle one needs.
 */
const OPENCODE_2_FIRST_ANSWER_TIMEOUT = "45 seconds";
// On a busy host each plugin activation reply can take 14 seconds. Bound
// the whole cold probe independently from an unanswered request.
const OPENCODE_2_COLD_START_DEADLINE = "2 minutes";
const isServiceUnavailable = Schema.is(ServiceUnavailableError);
const isActivatingPlugins = (error: unknown): boolean =>
  OpenCodeRuntime.isOpenCodeRuntimeError(error)
    ? isActivatingPlugins(error.cause)
    : isServiceUnavailable(error) && error.service === "plugin";

/** How long an answering server gets to finish loading a catalog it lists lazily. */
const OPENCODE_2_CATALOG_WAIT = "5 seconds";
/**
 * A new process has no earlier list to stand in, and its server may still be
 * starting, which is slowest right after a restart. A failed first read gets
 * this many more tries, this far apart, before the failure is the status.
 */
const OPENCODE_2_FIRST_READ_RETRIES = 3;
const OPENCODE_2_FIRST_READ_RETRY_WAIT = "4 seconds";
/**
 * Of those tries, how many a first read that got no answer in time may use.
 * Each waits the full first-answer timeout, and the server it started may be
 * up by then.
 */
const OPENCODE_2_UNANSWERED_READ_RETRIES = 1;

/**
 * The last list each instance gave. A settings change rebuilds the instance
 * and its loader; without this the rebuilt one starts from nothing, and one
 * slow answer then empties the model picker.
 */
const lastLoadedByKey = new Map<string, ReadonlyArray<OpenCode2Model>>();
const LAST_LOADED_KEYS = 8;

/**
 * A server loads its catalog lazily and lists nothing for its first few
 * hundred milliseconds, so an empty list is read again for a while. When the
 * server is too slow, fails, or still lists nothing, the last non-empty list
 * stands in and the result says it is not fresh, so the status can say so
 * instead of reporting an old list as just checked. `key` names the instance
 * the list belongs to.
 */
/** Short, as a new model changes nothing on this disk. */
export const OPENCODE_2_CATALOG_CACHE_MAX_AGE_MS = PROVIDER_STAT_CACHE_MAX_AGE_MS;

export const makeOpenCode2ModelLoader = <E>(
  list: Effect.Effect<ReadonlyArray<OpenCode2Model>, E>,
  options?: {
    readonly key?: string;
    readonly statKey?: Effect.Effect<string | null>;
    readonly maxAgeMs?: number;
  },
) =>
  Effect.sync(() => {
    const key = options?.key;
    const maxAgeMs = options?.maxAgeMs ?? OPENCODE_2_CATALOG_CACHE_MAX_AGE_MS;
    let lastLoaded: ReadonlyArray<OpenCode2Model> =
      key === undefined ? [] : (lastLoadedByKey.get(key) ?? []);
    let cachedFresh:
      | {
          readonly fingerprint: string;
          readonly loadedAt: number;
          readonly models: ReadonlyArray<OpenCode2Model>;
        }
      | undefined;
    const rememberFresh = (
      fingerprint: string | null,
      loadedAt: number,
      models: ReadonlyArray<OpenCode2Model>,
    ) => {
      cachedFresh = fingerprint !== null ? { fingerprint, loadedAt, models } : undefined;
    };
    const loaded = (
      models: ReadonlyArray<OpenCode2Model>,
      fingerprint: string | null,
      loadedAt: number,
    ): OpenCode2ModelList => {
      lastLoaded = models;
      rememberFresh(fingerprint, loadedAt, models);
      if (key !== undefined) {
        lastLoadedByKey.delete(key);
        lastLoadedByKey.set(key, models);
        if (lastLoadedByKey.size > LAST_LOADED_KEYS) {
          lastLoadedByKey.delete(lastLoadedByKey.keys().next().value as string);
        }
      }
      return { models, fresh: true };
    };
    const remembered = (): OpenCode2ModelList => ({ models: lastLoaded, fresh: false });
    return Effect.gen(function* () {
      const fingerprint = options?.statKey ? yield* options.statKey : null;
      const now = yield* Clock.currentTimeMillis;
      if (
        fingerprint !== null &&
        cachedFresh !== undefined &&
        cachedFresh.fingerprint === fingerprint &&
        now - cachedFresh.loadedAt < maxAgeMs
      ) {
        return { models: cachedFresh.models, fresh: true } satisfies OpenCode2ModelList;
      }
      const read = Effect.exit(
        list.pipe(
          Effect.timeoutOption(OPENCODE_2_FIRST_ANSWER_TIMEOUT),
          Effect.retry({
            while: (error) => lastLoaded.length === 0 && isActivatingPlugins(error),
            schedule: Schedule.spaced("1 second"),
          }),
        ),
      );
      let first = yield* read;
      for (
        let retry = 0, unanswered = 0;
        lastLoaded.length === 0 && retry < OPENCODE_2_FIRST_READ_RETRIES;
        retry++
      ) {
        if (first._tag === "Success") {
          if (first.value._tag === "Some") break;
          if (unanswered++ >= OPENCODE_2_UNANSWERED_READ_RETRIES) break;
        }
        yield* Effect.sleep(OPENCODE_2_FIRST_READ_RETRY_WAIT);
        first = yield* read;
      }
      if (first._tag === "Failure") {
        // With nothing to fall back on, the failure is the status.
        if (lastLoaded.length === 0) return yield* Effect.failCause(first.cause);
        yield* Effect.logWarning(
          "OpenCode 2 model list failed; keeping the last list",
          first.cause,
        );
        return remembered();
      }
      if (first.value._tag === "None") return remembered();
      if (first.value.value.length > 0) return loaded(first.value.value, fingerprint, now);
      const later = yield* list.pipe(
        Effect.repeat({
          until: (models) => models.length > 0,
          schedule: Schedule.spaced("250 millis"),
        }),
        Effect.timeoutOption(OPENCODE_2_CATALOG_WAIT),
        Effect.orElseSucceed(() => Option.none<ReadonlyArray<OpenCode2Model>>()),
      );
      if (later._tag === "Some" && later.value.length > 0) {
        return loaded(later.value, fingerprint, now);
      }
      // It answered and lists nothing: fresh if it never listed anything.
      if (lastLoaded.length > 0) return remembered();
      rememberFresh(fingerprint, now, []);
      return { models: [], fresh: true };
    }).pipe(
      Effect.timeoutOrElse({
        duration: OPENCODE_2_COLD_START_DEADLINE,
        orElse: () => Effect.succeed(remembered()),
      }),
    );
  });

/** A workspace's skills and commands, as an OpenCode 2 server lists them for its directory. */
export interface OpenCode2Workspace {
  readonly skills: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly description?: string | undefined;
  }>;
  readonly commands: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
  }>;
}

/**
 * OpenCode can list built-ins before it finishes scanning project skills.
 * Subscribe before the first read, which can start the scan. A directory
 * already served before subscription only gets this wait once.
 */
export const loadOpenCode2Workspace = <E>(
  read: Effect.Effect<OpenCode2Workspace, E>,
  scanned: Effect.Effect<void>,
  sawScan: boolean,
) =>
  Effect.gen(function* () {
    const first = yield* read;
    if (sawScan && first.commands.length > 0) return first;
    yield* scanned.pipe(Effect.timeoutOption("10 seconds"));
    return yield* read;
  });

export function openCode2SkillsToServerProviderSkills(
  skills: OpenCode2Workspace["skills"],
): ReadonlyArray<ServerProviderSkill> {
  return skills
    .map((skill) => {
      const description = trimOptional(skill.description);
      const displayName = trimOptional(skill.name);
      return {
        name: skill.id,
        path: skill.path,
        enabled: true,
        ...(displayName === undefined || displayName === skill.id ? {} : { displayName }),
        ...(description ? { description, shortDescription: description } : {}),
      };
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export function openCode2CommandsToServerProviderSlashCommands(
  commands: OpenCode2Workspace["commands"],
): ReadonlyArray<ServerProviderSlashCommand> {
  const slashCommands: ServerProviderSlashCommand[] = [COMPACT_SLASH_COMMAND];
  const names = new Set([COMPACT_SLASH_COMMAND.name]);
  for (const command of commands) {
    const name = trimOptional(command.name);
    if (!name || names.has(name)) continue;
    names.add(name);
    const description = trimOptional(command.description);
    slashCommands.push({ name, ...(description ? { description } : {}) });
  }
  return slashCommands;
}

/**
 * Every mode maps onto OpenCode 2 session rules. Auto asks like Supervised:
 * OpenCode has no reviewer that approves routine actions. Plan mode is its
 * `plan` agent, so the composer's mode toggle drives it.
 */
const OPENCODE_2_PRESENTATION = {
  ...OPENCODE_PRESENTATION,
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as const;

/** OpenCode's variants for a model that reasons or doesn't, with no efforts. */
const THINKING_SWITCH_VARIANTS = { none: "Off", thinking: "On" } as const;

/**
 * OpenCode only makes a "thinking" variant for a reasoning switch, so a model
 * that has one thinks or doesn't. Effort variants beside it (a config adding the
 * switch to a model OpenCode guessed efforts for) would change nothing; the
 * menu offers Off and On.
 */
function openCode2ModelCapabilities(model: OpenCode2Model): ModelCapabilities {
  const variants = model.variants.map(({ id }) => id);
  const isSwitch = variants.includes("thinking");
  return createModelCapabilities({
    contextWindow: model.contextWindow,
    optionDescriptors: isSwitch
      ? variantDescriptors(
          variants.filter((id) => Object.hasOwn(THINKING_SWITCH_VARIANTS, id)),
          model.defaultVariant,
          (id) => THINKING_SWITCH_VARIANTS[id as keyof typeof THINKING_SWITCH_VARIANTS],
        )
      : variantDescriptors(variants, model.defaultVariant),
    imageInput: model.imageInput,
  });
}

const checkOpenCode2 = Effect.fn("checkOpenCode2")(function* (
  settings: OpenCodeSettings,
  version: string,
  checkedAt: string,
  loadModels: Effect.Effect<OpenCode2ModelList, OpenCodeRuntime.OpenCodeRuntimeError>,
) {
  const result = yield* Effect.exit(loadModels);
  const probe = (
    status: "ready" | "warning" | "error",
    message: string,
    authenticated = status === "ready",
  ) => ({
    installed: true,
    version,
    status,
    auth: { status: authenticated ? ("authenticated" as const) : ("unknown" as const) },
    message,
  });
  if (result._tag === "Failure") {
    // The detail can carry a response body; it stays in the log, not the status.
    yield* Effect.logWarning("OpenCode 2 model list failed", result.cause);
    return buildServerProvider({
      presentation: OPENCODE_2_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(
        [],
        settings.customModels,
        DEFAULT_OPENCODE_MODEL_CAPABILITIES,
      ),
      // Compaction does not depend on the model catalog.
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe: probe("error", "OpenCode could not load its model list."),
    });
  }
  const listed = result.value.models;
  const models = providerModelsFromSettings(
    listed
      .filter((model) => listsProvider(settings, model.providerID))
      .map((model) => {
        const subProvider = subProviderLabelFor(model);
        return {
          slug: `${model.providerID}/${model.id}`,
          // One blank name would keep the whole account from every window and phone.
          name: nonEmptyTrimmed(model.name) ?? model.id,
          ...(subProvider ? { subProvider } : {}),
          isCustom: false,
          capabilities: openCode2ModelCapabilities(model),
        };
      })
      .toSorted((left, right) => left.name.localeCompare(right.name)),
    settings.customModels,
    DEFAULT_OPENCODE_MODEL_CAPABILITIES,
  );
  return buildServerProvider({
    presentation: OPENCODE_2_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    // Every session can compact; a workspace snapshot adds that directory's commands.
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe: !result.value.fresh
      ? {
          // Keep checking when the current list would otherwise come from the last answer.
          ...(listed.length > 0
            ? probe(
                "ready",
                `OpenCode was slow to answer, so these are the ${listed.length} model${listed.length === 1 ? "" : "s"} it listed before.`,
                false,
              )
            : probe("warning", "OpenCode is still starting, so its models are not listed yet.")),
          refreshing: true,
        }
      : listed.length > 0
        ? probe(
            "ready",
            `OpenCode ${version} lists ${listed.length} model${listed.length === 1 ? "" : "s"}.`,
          )
        : probe("warning", "OpenCode 2 is running, but it did not list any models yet."),
  });
});

const decodeConfigFile = Schema.decodeUnknownEffect(fromLenientJson(Schema.Unknown));

/**
 * OpenCode 2 starts without a word when a settings file of its own is no valid JSON, and the
 * models and servers in it are simply missing. 1.x refuses to start and says so itself.
 */
export const nameBrokenOpenCodeConfig = Effect.fn("nameBrokenOpenCodeConfig")(function* (
  provider: ServerProviderDraft,
  files: ReadonlyArray<string>,
) {
  if (provider.status !== "ready" && provider.status !== "warning") return provider;
  const fileSystem = yield* FileSystem.FileSystem;
  for (const file of files) {
    const text = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    if (text.trim() === "") continue;
    // OpenCode fills these in before it reads the file, also outside quotes.
    const filled = text.replace(/^\uFEFF/, "").replace(/\{(?:env|file):[^{}\n]*\}/g, "0");
    if (Exit.isSuccess(yield* Effect.exit(decodeConfigFile(filled)))) continue;
    return {
      ...provider,
      status: "warning" as const,
      message: `OpenCode ignores ${file} because it is not valid JSON. Fix the file, then check again.`,
    };
  }
  return provider;
});

/**
 * `probeRuntime` is the driver's memoized version probe: `opencode --version` for a local binary,
 * the version endpoints for a configured server. The status check refreshes it, so an in-place
 * upgrade re-routes the instance.
 */
export const checkOpenCodeProviderStatus = Effect.fn("checkOpenCodeProviderStatus")(function* (
  openCodeSettings: OpenCodeSettings,
  cwd: string,
  probeRuntime: Effect.Effect<ProbedOpenCode, OpenCodeRuntime.OpenCodeRuntimeError>,
  loadOpenCode2Models: Effect.Effect<OpenCode2ModelList, OpenCodeRuntime.OpenCodeRuntimeError>,
  outputLimits?: Map<string, number>,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  OpenCodeRuntime.OpenCodeRuntime | OpenCodeServerOwner.OpenCodeServerOwner
> {
  const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const serverOwner = yield* OpenCodeServerOwner.OpenCodeServerOwner;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const customModels = openCodeSettings.customModels;
  const isExternalServer = openCodeSettings.serverUrl.trim().length > 0;
  const platform = yield* HostProcess.Platform;

  const fallback = (
    cause: unknown,
    version: string | null = null,
    phase: "version" | "inventory" = "version",
  ) => {
    outputLimits?.clear();
    const failure = formatOpenCodeProbeError({
      cause,
      isExternalServer,
      phase,
      serverUrl: openCodeSettings.serverUrl,
      binaryPath: openCodeSettings.binaryPath,
      platform,
    });
    return buildServerProvider({
      presentation: OPENCODE_PRESENTATION,
      enabled: openCodeSettings.enabled,
      checkedAt,
      models: providerModelsFromSettings([], customModels, DEFAULT_OPENCODE_MODEL_CAPABILITIES),
      probe: {
        installed: failure.installed,
        version,
        status: "error",
        auth: { status: "unknown" },
        // A busy computer, not a broken program: asked again soon, and an account that worked
        // with this version stays usable meanwhile.
        ...(!isExternalServer && normalizedErrorMessage(cause)?.includes("took too long")
          ? { refreshing: true }
          : {}),
        message: failure.message,
      },
    });
  };

  if (!openCodeSettings.enabled) {
    return buildServerProvider({
      presentation: OPENCODE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: providerModelsFromSettings([], customModels, DEFAULT_OPENCODE_MODEL_CAPABILITIES),
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: isExternalServer
          ? "OpenCode is disabled in SSHCode settings. A server URL is configured."
          : "OpenCode is disabled in SSHCode settings.",
      },
    });
  }

  const probedExit = yield* Effect.exit(
    probeRuntime.pipe(
      Effect.mapError(
        (cause) =>
          new OpenCodeProbeError({
            cause,
            detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
          }),
      ),
    ),
  );
  if (probedExit._tag === "Failure") return fallback(Cause.squash(probedExit.cause));
  const probed = probedExit.value;
  if (probed.generation === "v2") {
    outputLimits?.clear();
    return yield* checkOpenCode2(openCodeSettings, probed.version, checkedAt, loadOpenCode2Models);
  }
  let version: string | null = probed.version;
  if (compareSemverVersions(probed.version, OpenCodeRuntime.MINIMUM_OPENCODE_VERSION) < 0) {
    return buildServerProvider({
      presentation: OPENCODE_PRESENTATION,
      enabled: openCodeSettings.enabled,
      checkedAt,
      models: providerModelsFromSettings([], customModels, DEFAULT_OPENCODE_MODEL_CAPABILITIES),
      probe: {
        installed: true,
        version: probed.version,
        status: "error",
        auth: { status: "unknown" },
        message: `OpenCode v${probed.version} is too old. Upgrade to v${OpenCodeRuntime.MINIMUM_OPENCODE_VERSION} or newer.`,
      },
    });
  }

  const loadInventory = (server: {
    readonly url: string;
    readonly serverPassword?: string;
    readonly version: string;
  }) =>
    openCodeRuntime
      .loadOpenCodeInventory(
        openCodeRuntime.createOpenCodeSdkClient({
          baseUrl: server.url,
          directory: cwd,
          ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
        }),
      )
      .pipe(Effect.map((inventory) => ({ inventory, version: server.version })));
  const inventoryEffect = isExternalServer
    ? openCodeRuntime
        .connectToOpenCodeServer({
          binaryPath: openCodeSettings.binaryPath,
          directory: cwd,
          serverUrl: openCodeSettings.serverUrl,
          ...(openCodeSettings.serverPassword
            ? { serverPassword: openCodeSettings.serverPassword }
            : {}),
        })
        .pipe(Effect.flatMap(loadInventory), Effect.scoped)
    : serverOwner.withServer(loadInventory);
  const inventoryExit = yield* Effect.exit(
    inventoryEffect.pipe(
      Effect.mapError(
        (cause) =>
          new OpenCodeProbeError({
            cause,
            detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
          }),
      ),
    ),
  );
  if (inventoryExit._tag === "Failure") {
    return fallback(Cause.squash(inventoryExit.cause), version, "inventory");
  }

  version = inventoryExit.value.version;

  const inventoryModels = flattenOpenCodeModels(
    inventoryExit.value.inventory,
    openCodeSettings,
    outputLimits,
  );
  const models = providerModelsFromSettings(
    inventoryModels,
    customModels,
    DEFAULT_OPENCODE_MODEL_CAPABILITIES,
  );
  const skills = openCodeSkillsToServerProviderSkills(inventoryExit.value.inventory.skills);
  const connectedCount = inventoryExit.value.inventory.providerList.connected.length;
  const catalogReady = connectedCount > 0 && inventoryModels.length > 0;
  return buildServerProvider({
    presentation: OPENCODE_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    skills,
    slashCommands: openCodeCommandsToServerProviderSlashCommands(
      inventoryExit.value.inventory.commands,
    ),
    probe: {
      installed: true,
      version,
      status: catalogReady ? "ready" : "warning",
      auth: {
        status: catalogReady ? "authenticated" : "unknown",
        type: "opencode",
      },
      message:
        connectedCount > 0 && !catalogReady
          ? "OpenCode upstream providers are connected, but it did not list any models yet."
          : connectedCount > 0
            ? `${connectedCount} upstream provider${connectedCount === 1 ? "" : "s"} connected through ${isExternalServer ? "the configured OpenCode server" : "OpenCode"}.`
            : isExternalServer
              ? "Connected to the configured OpenCode server, but it did not report any connected upstream providers."
              : "OpenCode is available, but it did not report any connected upstream providers.",
    },
  });
});
