import {
  lastingFailure,
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

const ProviderStatusCache = Schema.Struct({
  ...ServerProviderSchema.fields,
  configuredCredentialFingerprint: Schema.optional(Schema.String),
});
const decodeProviderStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderStatusCache),
);

/** Room for a program that lists some thousand models, as OpenCode does with a few gateway keys. */
const MAX_PROVIDER_STATUS_CACHE_BYTES = 4 * 1024 * 1024;

const mergeProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const cachedBySlug = new Map(
    cachedModels.filter((model) => !model.isCustom).map((model) => [model.slug, model]),
  );
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // The fallback snapshot is built from current settings and already carries
  // every custom model, so cached custom rows that are not in it were removed
  // while the cache was stale and must not come back.
  return [
    ...fallbackModels.map((model) =>
      model.isCustom ? model : (cachedBySlug.get(model.slug) ?? model),
    ),
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

/**
 * Built-in drivers in presentation order. Codex and Claude lead, the opt-in
 * providers follow, and unknown or fork drivers sort after every built-in.
 */
const BUILT_IN_DRIVER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
];

const driverRank = (driver: string): number => {
  const index = BUILT_IN_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? BUILT_IN_DRIVER_ORDER.length : index;
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver &&
  (input.cachedProvider.continuation === undefined ||
    input.fallbackProvider.continuation === undefined ||
    input.cachedProvider.continuation.groupKey === input.fallbackProvider.continuation.groupKey);

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  if (
    !input.fallbackProvider.enabled ||
    input.cachedProvider.enabled !== input.fallbackProvider.enabled
  ) {
    return {
      ...input.fallbackProvider,
      ...(lastingFailure(input.cachedProvider)
        ? { recentFailure: input.cachedProvider.recentFailure }
        : {}),
    };
  }

  const { message: _fallbackMessage, ...fallbackWithoutMessage } = input.fallbackProvider;
  // A pending driver's bundled rows are placeholders. A complete cache already knows the
  // detected inventory, including which models the installed version is too old to run.
  const currentCustom = input.fallbackProvider.models.filter((model) => model.isCustom);
  const customSlugs = new Set(currentCustom.map((model) => model.slug));
  const models =
    input.fallbackProvider.refreshing &&
    input.cachedProvider.models.some((model) => !model.isCustom)
      ? [
          ...input.cachedProvider.models.filter(
            (model) => !model.isCustom && !customSlugs.has(model.slug),
          ),
          ...currentCustom,
        ]
      : mergeProviderModels(input.fallbackProvider.models, input.cachedProvider.models);
  const { action: _authAction, ...auth } = input.cachedProvider.auth;
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    ...(lastingFailure(input.cachedProvider)
      ? { recentFailure: input.cachedProvider.recentFailure }
      : {}),
    models,
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    auth,
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
    ...(input.cachedProvider.nativeSessions === undefined
      ? {}
      : { nativeSessions: input.cachedProvider.nativeSessions }),
    ...(input.cachedProvider.configurableProviders === undefined
      ? {}
      : { configurableProviders: input.cachedProvider.configurableProviders }),
    ...(input.cachedProvider.updateRequiredModels === undefined
      ? {}
      : { updateRequiredModels: input.cachedProvider.updateRequiredModels }),
    ...(input.cachedProvider.nativeAutoCompactTokens === undefined
      ? {}
      : { nativeAutoCompactTokens: input.cachedProvider.nativeAutoCompactTokens }),
    ...(input.cachedProvider.homeInstructions === undefined
      ? {}
      : { homeInstructions: input.cachedProvider.homeInstructions }),
    ...(input.cachedProvider.nativeModelDefaults === undefined
      ? {}
      : { nativeModelDefaults: input.cachedProvider.nativeModelDefaults }),
  };

  if (hydratedProvider.refreshing && hydratedProvider.auth.status !== "unauthenticated") {
    return { ...hydratedProvider, message: "Refreshing provider status…" };
  }
  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

/**
 * Resolve the on-disk cache path for a provider instance snapshot.
 *
 * File naming: `<cacheDir>/<instanceId>.json`. For the default instance of
 * a built-in kind this equals the legacy `<kind>.json` path (because
 * `defaultInstanceIdForDriver(kind).toString() === kind`), so existing
 * cached snapshots remain readable without any rename step.
 *
 * Non-default instances (e.g. `codex_personal`) land in their own files and
 * never collide with other instances.
 *
 * Cache contents must still carry matching `instanceId` + `driver` identity
 * before hydration. The filename alone is not trusted as a routing key.
 */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readProviderStatusCache = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => undefined));
    if (!info || Number(info.size) > MAX_PROVIDER_STATUS_CACHE_BYTES) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeProviderStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            errorTag: causeErrorTag(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  });

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
  readonly configuredCredentialFingerprint?: string | undefined;
}) => {
  const {
    updateState: _updateState,
    refreshing: _refreshing,
    auth: { action: _authAction, ...auth },
    usageLimits,
    ...machineProvider
  } = input.provider;
  const { refreshing: _usageRefreshing, ...savedLimits } = usageLimits ?? {};
  const cacheableProvider = {
    ...machineProvider,
    configuredCredentialFingerprint: input.configuredCredentialFingerprint,
    auth,
    ...(usageLimits
      ? {
          usageLimits: {
            ...savedLimits,
            windows: usageLimits.windows.map(
              ({
                recentPercentPerHour: _pace,
                recentUsageFlat: _flat,
                recentPaceComparison: _comparison,
                ...window
              }) => window,
            ),
          },
        }
      : {}),
  };
  const contents = `${JSON.stringify(cacheableProvider)}\n`;
  const bytes = Buffer.byteLength(contents);
  if (bytes > MAX_PROVIDER_STATUS_CACHE_BYTES)
    return Effect.logWarning("provider status is too large to save, keeping the older one", {
      path: input.filePath,
      bytes,
    });
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents,
  });
};
