import {
  ClientSettingsSchema,
  type ClientSettingsPatch,
  type EnvironmentId,
  isNullableProjectSettingsOverride,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  ServerSettings,
  type T3ProjectFile,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
  resolveWorktreeCleanup,
  type ProjectSettingSource,
} from "@t3tools/shared/projectSettings";
import {
  getBackgroundActivityPresetSettings,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import { applyBackgroundActivityPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import type * as Cause from "effect/Cause";
import { settingSaveFailure } from "../../state/settingSaveNotice";
import * as Struct from "effect/Struct";

import {
  isConnectedWithConfig,
  type ResolvedSettingsScope,
  type ScopedSettingsEnvironment,
} from "./settingsScope";

export type ScopedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;
/** A function where a patch is built on what each computer has now, as one object replaces it whole. */
export type ScopedSettingsUpdate =
  | ScopedSettingsPatch
  | ((
      current: ServerSettings,
      target: Pick<ScopedSettingsTarget, "environmentId" | "projectId">,
    ) => ServerSettingsPatch);

const SERVER_KEYS = new Set<string>(Object.keys(ServerSettings.fields));
const CLIENT_KEYS = new Set<string>(Object.keys(ClientSettingsSchema.fields));
const PROJECT_SCOPED_KEYS = new Set<string>(PROJECT_SCOPED_SERVER_SETTING_KEYS);

export function isProjectScopedSettingKey(key: string): key is ProjectScopedServerSettingKey {
  return PROJECT_SCOPED_KEYS.has(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the scope's settings are still on their way to a window that just opened. The page waits
 * for them, as the defaults would look like choices. It never waits for a computer that is away.
 */
export function scopedSettingsArriving(input: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly environments: ReadonlyArray<
    Pick<ScopedSettingsEnvironment, "environmentId" | "connection" | "serverConfig">
  >;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** The list of computers is not read yet, or this computer is not on it yet. */
  readonly listPending: boolean;
}) {
  return (
    input.listPending ||
    input.environments.some(
      ({ environmentId, connection, serverConfig }) =>
        input.environmentIds.includes(environmentId) &&
        (connection.phase === "connecting" ||
          // This computer connects by itself, right after it is listed.
          (connection.phase === "available" && environmentId === input.primaryEnvironmentId) ||
          (connection.phase === "connected" && serverConfig === null)),
    )
  );
}

/** The representative supplies display values, never the set of write targets. */
export function selectScopedSettingsEnvironments<T extends ScopedSettingsEnvironment>(
  scope: ResolvedSettingsScope,
  available: readonly T[],
  primaryEnvironmentId: EnvironmentId | null,
) {
  const selectedIds = new Set(scope.environmentIds);
  const environments = available.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const connectedEnvironments = environments.filter(isConnectedWithConfig);
  const environment =
    connectedEnvironments.find((candidate) => candidate.environmentId === primaryEnvironmentId) ??
    connectedEnvironments[0] ??
    null;
  return { environments, connectedEnvironments, environment };
}

/**
 * One (environment, project) pair the scope writes to, with that project's
 * effective settings. Environment scopes have no member and read the
 * environment settings directly.
 */
export interface ScopedSettingsTarget {
  readonly environmentId: EnvironmentId;
  /** The environment's label; a project is the same project on every environment. */
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: Readonly<Record<ProjectScopedServerSettingKey, ProjectSettingSource>>;
}

/** Effective settings per connected target: members at project scope, environments otherwise. */
export function resolveScopedSettingsTargets(
  scope: ResolvedSettingsScope,
  connectedEnvironments: readonly ScopedSettingsEnvironment[],
  // Each member's decoded t3.json, keyed by physical project key, once read.
  // A member absent here has no file tier yet; null is a missing or invalid file.
  projectFiles?: ReadonlyMap<string, T3ProjectFile | null>,
): readonly ScopedSettingsTarget[] {
  const byId = new Map(
    connectedEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  if (scope.kind === "project" || scope.kind === "checkout") {
    return scope.members.flatMap((member) => {
      const environment = byId.get(member.environmentId);
      if (!environment?.serverConfig) return [];
      const projectFile = projectFiles?.get(member.physicalProjectKey);
      const resolved =
        projectFile === undefined
          ? resolveProjectSettings(environment.serverConfig.settings, member.id)
          : resolveProjectSettings(environment.serverConfig.settings, member.id, null, projectFile);
      return [
        {
          environmentId: member.environmentId,
          label: environment.label,
          projectId: member.id,
          settings: resolved.settings,
          sources: resolved.sources,
        },
      ];
    });
  }
  return connectedEnvironments.flatMap((environment) =>
    environment.serverConfig
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            projectId: null,
            settings: environment.serverConfig.settings,
            sources: resolveProjectSettings(environment.serverConfig.settings, null).sources,
          },
        ]
      : [],
  );
}

export function scopedSettingsAreMixed(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}

export type ScopedSettingSource = ProjectSettingSource | "mixed";

/** Whether the keys are overridden on every target, inherited on every target, or split. */
export function scopedSettingsSource(
  targets: readonly Pick<ScopedSettingsTarget, "sources">[],
  keys: readonly (keyof ServerSettings)[],
): ScopedSettingSource {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0 || targets.length === 0) return "environment";
  const sources = new Set(targets.flatMap((target) => scoped.map((key) => target.sources[key])));
  return sources.size > 1
    ? "mixed"
    : sources.has("project")
      ? "project"
      : sources.has("t3.json")
        ? "t3.json"
        : "environment";
}

interface ScopedServerWrite {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly patch: ServerSettingsPatch;
  /** The environment's settings before the write, to tell a dropped key from a saved one. */
  readonly previous: ServerSettings;
}

function projectOverrideWrites(
  scope: Extract<ResolvedSettingsScope, { kind: "project" | "checkout" }>,
  environments: readonly ScopedSettingsEnvironment[],
  update: (
    settings: ServerSettings,
    projectId: ProjectId,
    environmentId: EnvironmentId,
  ) => {
    keys: readonly ProjectScopedServerSettingKey[];
    entry: ProjectSettingsOverrides | null;
    edit?: ServerSettingsPatch;
  } | null,
): ScopedServerWrite[] {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<string, ScopedServerWrite>();
  for (const { environmentId, id } of scope.members) {
    const environment = byId.get(environmentId);
    if (
      !environment?.serverConfig ||
      environment.connection.phase !== "connected" ||
      environment.serverConfig.environment?.capabilities.projectSettingsOverrides !== true
    ) {
      continue;
    }
    const previous = environment.serverConfig.settings;
    const change = update(previous, id, environmentId);
    if (!change) continue;
    const { keys, entry, edit } = change;
    const styleKeys =
      edit?.sourceControlWritingStyle && Struct.keys(edit.sourceControlWritingStyle);
    const editedRules =
      edit?.worktreeCleanup?.mode === "custom" ? Struct.keys(edit.worktreeCleanup.rules) : [];
    // Without a rule it is the switch to Custom, which counts whatever the policy is by now.
    const ruleKeys = editedRules.length > 0 ? editedRules : undefined;
    // These instructions apply to every entry in one request. Only group like edits.
    const group = JSON.stringify([environmentId, keys, styleKeys, ruleKeys]);
    const existing = writes.get(group);
    writes.set(group, {
      environmentId,
      label: environment.label,
      previous,
      patch: {
        projectSettingsOverrideKeys: keys,
        ...(styleKeys ? { projectWritingStyleKeys: styleKeys } : {}),
        ...(ruleKeys ? { projectWorktreeRuleKeys: ruleKeys } : {}),
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [id]: entry,
        },
      },
    });
  }
  return [...writes.values()].map((write) => {
    const { projectWorktreeRuleKeys: ruleKeys, ...patch } = write.patch;
    if (!ruleKeys) return write;
    const ids = Struct.keys(patch.projectSettingsOverrides!);
    const custom = ids.filter(
      (id) => write.previous.projectSettingsOverrides[id]?.worktreeCleanup?.mode === "custom",
    );
    // Guard existing custom policies against stale edits. Other checkouts are entering
    // Custom for the first time and need their own complete set of rules.
    if (custom.length === ids.length) return write;
    if (!custom.length) return { ...write, patch };
    return {
      ...write,
      patch: {
        ...patch,
        projectWorktreeRuleKeysByProject: Object.fromEntries(custom.map((id) => [id, ruleKeys])),
      },
    };
  });
}

function projectEntry(
  settings: ServerSettings,
  projectId: ProjectId,
  effective: ServerSettings,
  edit: ServerSettingsPatch,
  keys: readonly ProjectScopedServerSettingKey[],
): ProjectSettingsOverrides {
  const next: Record<string, unknown> = { ...settings.projectSettingsOverrides[projectId] };
  for (const key of keys) {
    const value = edit[key];
    if (key === "worktreeCleanup" && edit.worktreeCleanup?.mode === "custom") {
      next[key] = {
        mode: "custom",
        rules: { ...resolveWorktreeCleanup(settings, projectId), ...edit.worktreeCleanup.rules },
      };
    } else if (value === null && !isNullableProjectSettingsOverride(key)) {
      // Inherit removes a key unless null is itself a valid choice.
      delete next[key];
    } else if (
      key.endsWith("ModelSelection") &&
      isPlainObject(value) &&
      "instanceId" in value &&
      "model" in value
    ) {
      // Picking a model replaces its options, including when the new pick has none.
      next[key] = value;
    } else {
      // Complete a partial edit from this checkout's own effective value for older servers.
      const base = effective[key];
      next[key] = isPlainObject(value) && isPlainObject(base) ? { ...base, ...value } : value;
    }
  }
  return next as ProjectSettingsOverrides;
}

function environmentPatch(
  previous: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const activity = patch.backgroundActivity;
  if (activity?.edit) {
    // Older computers ignore edit and replace the entire profile, including unrelated intervals.
    patch = {
      ...patch,
      backgroundActivity: {
        ...applyBackgroundActivityPatch(
          normalizeServerBackgroundActivitySettings(previous),
          activity,
        ),
        edit: activity.edit,
      },
    };
  }
  if (!previous.worktreeCleanup || !patch.storageCleanup) return patch;
  const rules = Object.entries(patch.storageCleanup).filter(([key]) => key.startsWith("worktree"));
  if (!rules.length) return patch;
  return {
    ...patch,
    worktreeCleanup: {
      mode: "custom",
      rules: {
        // Custom merges the edited rules on the computer. Off needs its disabled rules as the base.
        ...(previous.worktreeCleanup.mode === "off" ? resolveWorktreeCleanup(previous, null) : {}),
        ...Object.fromEntries(rules),
      },
    },
  };
}

/**
 * Environment scopes write the patch to every connected environment; project
 * and checkout scopes write the scopable keys into each member's override
 * entry on its environment. Client keys always persist locally.
 */
export function planScopedSettingsPatch(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  update: ScopedSettingsUpdate,
) {
  const { connectedEnvironments } = selectScopedSettingsEnvironments(scope, environments, null);
  const patch = typeof update === "function" ? {} : update;
  const clientPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => CLIENT_KEYS.has(key) && !SERVER_KEYS.has(key)),
  ) as ClientSettingsPatch;
  const serverPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => SERVER_KEYS.has(key)),
  ) as ServerSettingsPatch;
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  let unscopable = false;
  let serverWrites: ScopedServerWrite[] = [];
  let empty = typeof update !== "function" && Object.keys(patch).length === 0;
  if (typeof update === "function" || Object.keys(serverPatch).length) {
    if (isProjectScope) {
      serverWrites = projectOverrideWrites(
        scope,
        connectedEnvironments,
        (settings, projectId, environmentId) => {
          const effective = resolveProjectSettings(settings, projectId).settings;
          const edit =
            typeof update === "function"
              ? update(effective, { environmentId, projectId })
              : serverPatch;
          const keys = Object.keys(edit);
          if (!keys.length) {
            empty = true;
            return null;
          }
          if (!keys.every(isProjectScopedSettingKey)) {
            unscopable = true;
            return null;
          }
          return { keys, edit, entry: projectEntry(settings, projectId, effective, edit, keys) };
        },
      );
      if (unscopable) serverWrites = [];
    } else if (scope.kind === "all" || scope.kind === "environment") {
      for (const { environmentId, label, serverConfig } of connectedEnvironments) {
        if (!serverConfig) continue;
        const previous = serverConfig.settings;
        const edit =
          typeof update === "function"
            ? update(previous, { environmentId, projectId: null })
            : serverPatch;
        if (!Object.keys(edit).length) {
          empty = true;
          continue;
        }
        serverWrites.push({
          environmentId,
          label,
          previous,
          patch: environmentPatch(previous, edit),
        });
      }
    }
  }
  const hasClientWrite = Object.keys(clientPatch).length > 0;
  const hasWrite = hasClientWrite || serverWrites.length > 0;
  const unavailableReason =
    hasWrite || (empty && !unscopable)
      ? null
      : scope.kind === "unavailable"
        ? scope.message
        : unscopable
          ? "This setting is for the whole computer, so a project can’t change it."
          : isProjectScope
            ? "Connect the selected checkouts, or update their computers, to save a project override."
            : `Connect ${scope.kind === "environment" ? scope.label : "a computer"} to save this setting.`;
  return { clientPatch, hasClientWrite, serverWrites, unavailableReason };
}

/** Remove the keys' project overrides so each member inherits its environment value again. */
export function planScopedSettingsClear(
  scope: ResolvedSettingsScope,
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const serverWrites =
    scope.kind === "project" || scope.kind === "checkout"
      ? projectOverrideWrites(scope, environments, (settings, projectId) => ({
          keys,
          entry: clearProjectSettingsOverrides(settings, projectId, keys),
        }))
      : [];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0
        ? null
        : "Connect the selected checkouts, or update their computers, to reset this override.",
  };
}

export interface ProjectOverrideEntry {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/**
 * The projects on the selected environments that override `keys`. An
 * environment edit leaves these untouched, so the row can name them and
 * offer to clear them.
 */
export function listProjectOverrides(
  environments: readonly ScopedSettingsEnvironment[],
  keys: readonly (keyof ServerSettings)[],
): readonly ProjectOverrideEntry[] {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0) return [];
  return environments.flatMap((environment) => {
    const overrides = environment.serverConfig?.settings.projectSettingsOverrides;
    if (!overrides) return [];
    return Object.entries(overrides).flatMap(([projectId, entry]) =>
      scoped.some((key) => Object.hasOwn(entry, key))
        ? [{ environmentId: environment.environmentId, projectId: projectId as ProjectId }]
        : [],
    );
  });
}

/** Drop `keys` from the named project entries so they follow the environment again. */
export function planProjectOverridesClear(
  environments: readonly ScopedSettingsEnvironment[],
  entries: readonly ProjectOverrideEntry[],
  keys: readonly ProjectScopedServerSettingKey[],
) {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  const writes = new Map<EnvironmentId, ScopedServerWrite>();
  for (const { environmentId, projectId } of entries) {
    const environment = byId.get(environmentId);
    if (!environment?.serverConfig || environment.connection.phase !== "connected") continue;
    const settings = environment.serverConfig.settings;
    const existing = writes.get(environmentId);
    writes.set(environmentId, {
      environmentId,
      label: environment.label,
      previous: settings,
      patch: {
        projectSettingsOverrideKeys: keys,
        projectSettingsOverrides: {
          ...existing?.patch.projectSettingsOverrides,
          [projectId]: clearProjectSettingsOverrides(settings, projectId, keys),
        },
      },
    });
  }
  const serverWrites = [...writes.values()];
  return {
    clientPatch: {} as ClientSettingsPatch,
    hasClientWrite: false,
    serverWrites,
    unavailableReason:
      serverWrites.length > 0 ? null : "Connect the computers to reset these overrides.",
  };
}

/**
 * Whether a server kept `before` where `value` asked for a change. Objects are
 * compared field by field, so a nested key an older server dropped is caught
 * even when a sibling field saved. A null clears the field; strings may come
 * back trimmed.
 */
function writeWasDropped(value: unknown, before: unknown, saved: unknown): boolean {
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key)),
    );
  }
  const unchanged =
    typeof value === "string" && typeof before === "string"
      ? value.trim() === before
      : Equal.equals(value, before);
  return !unchanged && Equal.equals(saved, before);
}

/**
 * An older server drops keys it does not know, top-level or nested, and still
 * succeeds. Left unreported, the row stays mixed forever.
 */
function droppedSettingKeys(write: ScopedServerWrite, saved: ServerSettings | undefined) {
  if (saved === undefined) return [];
  if (
    (write.patch.projectWorktreeRuleKeys || write.patch.projectWorktreeRuleKeysByProject) &&
    write.patch.projectSettingsOverrides &&
    Struct.keys(write.patch.projectSettingsOverrides).some(
      (id) => saved.projectSettingsOverrides[id]?.worktreeCleanup?.mode !== "custom",
    )
  )
    return ["worktreeCleanup"];
  return Object.entries(write.patch).flatMap(([key, value]) => {
    // Edit instructions are part of the request only.
    if (!Object.hasOwn(ServerSettings.fields, key)) return [];
    const activity = write.patch.backgroundActivity;
    if (key === "backgroundActivity" && activity) {
      // Another window may have changed the profile. A matching default has no stored override.
      const edit = activity.edit;
      if (edit) {
        const actual = resolveServerBackgroundActivitySettings(saved);
        if (edit === "baseProfile") return actual.profile === activity.baseProfile ? [] : [key];
        const expected =
          activity.overrides?.[edit] ?? getBackgroundActivityPresetSettings(actual.profile)[edit];
        return Equal.equals(actual[edit], expected) ? [] : [key];
      }
      value = normalizeBackgroundActivitySettings({
        ...write.previous.backgroundActivity,
        ...activity,
      });
    }
    const setting = key as keyof ServerSettings;
    return writeWasDropped(value, write.previous[setting], saved[setting]) ? [key] : [];
  });
}

/** Wait for every target so a failed environment does not hide successful or later writes. */
export async function persistScopedSettingsPatch(
  plan: ReturnType<typeof planScopedSettingsPatch>,
  persistServer: (input: {
    environmentId: EnvironmentId;
    input: { patch: ServerSettingsPatch };
  }) => Promise<{
    readonly _tag: "Success" | "Failure";
    readonly cause?: Cause.Cause<unknown>;
    readonly value?: ServerSettings;
  }>,
  persistClient: (patch: ClientSettingsPatch) => void,
) {
  if (plan.hasClientWrite) persistClient(plan.clientPatch);
  const results = await Promise.allSettled(
    plan.serverWrites.map(({ environmentId, patch }) =>
      persistServer({ environmentId, input: { patch } }),
    ),
  );
  // Different checkout edits can require separate requests to the same computer.
  const saved = new Map<EnvironmentId, ScopedServerWrite>();
  // One of them can be refused while the other got no answer: both are said.
  const failed = new Map<string, ScopedServerWrite & { message: string | null }>();
  const fail = (write: ScopedServerWrite, message: string | null) =>
    failed.set(`${write.environmentId} ${message === null}`, { ...write, message });
  for (const [index, environment] of plan.serverWrites.entries()) {
    const result = results[index]!;
    const { environmentId, patch } = environment;
    if (result.status === "fulfilled" && result.value._tag === "Success") {
      if (droppedSettingKeys(environment, result.value.value).length === 0) {
        saved.set(environmentId, environment);
      } else {
        fail(
          environment,
          patch.projectWorktreeRuleKeys || patch.projectWorktreeRuleKeysByProject
            ? "Worktree cleanup changed. Check this project's rules and try again."
            : "Update SSHCode on this computer to use this setting.",
        );
      }
      continue;
    }
    fail(
      environment,
      settingSaveFailure(result.status === "rejected" ? result.reason : result.value.cause),
    );
  }
  for (const { environmentId } of failed.values()) saved.delete(environmentId);
  const failedEnvironments = [...failed.values()];
  const savedEnvironments = [...saved.values()];
  return {
    failedEnvironments,
    savedEnvironments,
    savedEnvironmentCount: savedEnvironments.length,
  };
}
