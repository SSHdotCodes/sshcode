/**
 * AntigravityUsage - Antigravity's usage history as a usage source.
 *
 * Antigravity keeps conversations in SQLite databases under its data
 * directories and each instance's profile. Parsed databases stay in memory
 * while a database and its WAL keep the same `(size, mtime, ctime)`, so a
 * warm scan decodes only what changed.
 *
 * @module provider/Drivers/AntigravityUsage
 */

import { type AntigravitySettings, type ServerSettings, UsageReadError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_USAGE_CACHE_FILE_NAME,
  loadAntigravityUsageDiskCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  saveAntigravityUsageDiskCache,
} from "./antigravityUsageReader.ts";

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    /** Every Antigravity store: the data directories and each configured instance's profile. */
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      readonly windowStartMs: number;
      /** Names the instance a folder belongs to. */
      readonly settings?: ServerSettings;
      /** When false, never block on a full uncached rescan; return cached data and refresh in background. */
      readonly awaitRefresh?: boolean;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
  }
>()("t3/provider/Drivers/AntigravityUsage") {}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_USAGE_CACHE_FILE_NAME);
  const loadLock = yield* Semaphore.make(1);
  const saveLock = yield* Semaphore.make(1);
  const refreshLock = yield* Semaphore.make(1);
  let diskCacheLoaded = false;

  const ensureDiskCacheLoaded = loadLock.withPermit(
    Effect.suspend(() => {
      if (diskCacheLoaded) return Effect.void;
      return loadAntigravityUsageDiskCache(cachePath, cache).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            diskCacheLoaded = true;
          }),
        ),
        Effect.asVoid,
      );
    }),
  );

  const persistDiskCache = (ownedRoots: readonly string[]) =>
    saveLock.withPermit(saveAntigravityUsageDiskCache(cachePath, cache, { ownedRoots }));

  // Deduplicate concurrent full scans for the same canonical root set so a cold
  // startup never decodes the same databases twice while still always awaiting
  // authoritative totals (never returning partial totals).
  const inFlightScans = new Map<string, Deferred.Deferred<void>>();

  const ensureRootsLoaded = (dirs: readonly string[]) =>
    Effect.gen(function* () {
      const key = [...dirs].sort().join("\0");
      const active = yield* refreshLock.withPermit(
        Effect.gen(function* () {
          const existing = inFlightScans.get(key);
          if (existing !== undefined) {
            return { leader: false as const, done: existing };
          }
          const created = yield* Deferred.make<void>();
          inFlightScans.set(key, created);
          return { leader: true as const, done: created };
        }),
      );
      if (!active.leader) {
        yield* Deferred.await(active.done);
        return false;
      }
      let changed = false;
      try {
        const result = yield* readAntigravityUsage(dirs, 0, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        changed = result.changed;
      } finally {
        inFlightScans.delete(key);
        yield* Deferred.succeed(active.done, undefined);
      }
      return changed;
    });

  /** `ANTIGRAVITY_DATA_DIR` (comma-separated) or the defaults, canonicalized. */
  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const configured = environment["ANTIGRAVITY_DATA_DIR"]
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const defaults = [
      ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
        path.join(home, ".gemini", name),
      ),
      path.join(home, ".config", "antigravity"),
    ];
    const canonical = new Set<string>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      canonical.add(
        yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
    }
    return [...canonical];
  });

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    windowStartMs,
    settings,
  }) {
    yield* ensureDiskCacheLoaded;
    const roots: Array<string> = [];
    // Which instance's work a folder holds, so plans count their own usage. An instance set to
    // the user's own agy CLI (or given its own data folder) writes there; one on the bundled
    // runtime writes only to its profile.
    const owners = new Map<string, Set<string>>();
    const own = (root: string, instanceId: string) =>
      owners.set(root, (owners.get(root) ?? new Set()).add(instanceId));
    for (const instance of instances) {
      const instanceRoots = yield* dataRoots(instance.environment);
      roots.push(...instanceRoots);
      const ownsDataRoots =
        Boolean(instance.config?.binaryPath?.trim()) ||
        Boolean(instance.environment["ANTIGRAVITY_DATA_DIR"]?.trim());
      if (instance.configured && ownsDataRoots) {
        for (const root of instanceRoots) own(root, instance.instanceId);
      }
    }
    // Only configured instances have a profile; the implicit default never ran.
    for (const { instanceId } of instances.filter((instance) => instance.configured)) {
      const directories = yield* resolveAntigravityInstanceDirectories(
        host.paths.stateDir,
        instanceId,
      ).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Antigravity profile directory could not be resolved.",
              cause,
            }),
        ),
      );
      roots.push(path.join(directories.profile, "antigravity-acp"));
      own(path.join(directories.profile, "antigravity-acp"), instanceId);
    }
    // Removed instances no longer own an account, but their managed profiles retain usage.
    const profilesDirectory = path.join(host.paths.stateDir, "providers", "antigravity");
    const profiles = yield* fileSystem
      .readDirectory(profilesDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const profile of profiles) {
      if (/^[a-f0-9]{64}$/u.test(profile)) {
        roots.push(path.join(profilesDirectory, profile, "antigravity-acp"));
      }
    }
    const conversationDirs = new Set<string>();
    const dirOwners = new Map<string, Set<string>>();
    for (const root of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      const canonical = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      conversationDirs.add(canonical);
      for (const owner of owners.get(root) ?? []) {
        dirOwners.set(canonical, (dirOwners.get(canonical) ?? new Set()).add(owner));
      }
    }
    const dirs = [...conversationDirs];
    // Always return authoritative totals: warm restarts hit the disk cache in
    // milliseconds, while cold starts or large deltas await one deduplicated scan
    // per root set instead of returning partial totals.
    const refreshedChanged = yield* ensureRootsLoaded(dirs);
    const result = yield* readAntigravityUsage(dirs, windowStartMs, cache).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (refreshedChanged || result.changed) {
      yield* persistDiskCache(dirs).pipe(Effect.forkDetach);
    }
    const refreshing = false;
    const scanned: ProviderUsageScan[] = [];
    for (const dir of conversationDirs) {
      const exists = yield* fileSystem
        .exists(dir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const failed = result.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      // A folder two instances share stays unattributed rather than counted twice.
      const dirOwner = dirOwners.get(dir);
      const instanceId = dirOwner?.size === 1 ? [...dirOwner][0]! : undefined;
      const displayName =
        instanceId === undefined
          ? undefined
          : settings?.providerInstances?.[instanceId as never]?.displayName?.trim() || undefined;
      scanned.push({
        dir,
        ...(instanceId === undefined ? {} : { instanceId }),
        ...(displayName === undefined ? {} : { displayName }),
        files: !exists && !failed ? null : result.files.filter((file) => file.root === dir),
        status: failed ? "partial" : "ok",
        ...(refreshing ? { refreshing: true } : {}),
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
      });
    }
    return scanned;
  });

  return AntigravityUsage.of({ scan });
});

export const layer = Layer.effect(AntigravityUsage, make);

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  scan: ({ instances, windowStartMs, settings, awaitRefresh }) =>
    AntigravityUsage.pipe(
      Effect.flatMap((usage) => usage.scan({ instances, windowStartMs, settings, awaitRefresh })),
    ),
};
