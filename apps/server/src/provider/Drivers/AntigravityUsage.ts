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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { resolveAntigravityUserHome } from "./AntigravitySkills.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_USAGE_CACHE_DIRECTORY,
  loadAntigravityUsageDiskCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  saveAntigravityUsageDiskCache,
} from "./antigravityUsageReader.ts";

/** How often parsed databases are written to disk while conversations keep growing. */
const SAVE_EVERY_MS = 60_000;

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
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_USAGE_CACHE_DIRECTORY);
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

  // A busy conversation changes on every scan; what a restart misses it reads again.
  let savedAt = -Infinity;
  const persistDiskCache = saveLock.withPermit(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - savedAt < SAVE_EVERY_MS) return;
      savedAt = now;
      yield* saveAntigravityUsageDiskCache(cachePath, cache);
    }),
  );

  // Deduplicate concurrent full scans for the same canonical root set so a cold
  // startup or background refresh never decodes the same databases twice.
  type FullScanResult = Effect.Success<ReturnType<typeof readAntigravityUsage>>;
  const inFlightScans = new Map<string, Deferred.Deferred<FullScanResult>>();

  const runFullScan = (dirs: readonly string[]) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = [...dirs].sort().join("\0");
        const active = yield* refreshLock.withPermit(
          Effect.sync(() => {
            const existing = inFlightScans.get(key);
            if (existing !== undefined) {
              return { leader: false as const, done: existing };
            }
            const created = Deferred.makeUnsafe<FullScanResult>();
            inFlightScans.set(key, created);
            return { leader: true as const, done: created };
          }),
        );
        if (!active.leader) {
          return yield* restore(Deferred.await(active.done));
        }
        yield* readAntigravityUsage(dirs, 0, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.tap((result) =>
            result.changed ? persistDiskCache.pipe(Effect.forkDetach) : Effect.void,
          ),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              inFlightScans.delete(key);
              return Deferred.done(active.done, exit);
            }),
          ),
          Effect.forkDetach,
        );
        return yield* restore(Deferred.await(active.done));
      }),
    );

  /** `ANTIGRAVITY_DATA_DIR` (comma-separated) or the defaults, canonicalized. */
  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
    home: string,
  ) {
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
    awaitRefresh,
  }) {
    yield* ensureDiskCacheLoaded;
    const roots: Array<string> = [];
    // Both the original ACP server and the agy CLI can have history for one account.
    const owners = new Map<string, Set<string>>();
    const own = (root: string, instanceId: string) =>
      owners.set(root, (owners.get(root) ?? new Set()).add(instanceId));
    const platform = yield* HostProcess.Platform;
    const hostHome = yield* HostProcess.HomeDirectory;
    for (const instance of instances) {
      const home = resolveAntigravityUserHome(platform, instance.environment, hostHome);
      const instanceRoots = yield* dataRoots(instance.environment, home);
      roots.push(...instanceRoots);
      if (!instance.configured) continue;
      const { instanceId } = instance;
      const directories = yield* resolveAntigravityInstanceDirectories(
        host.paths.stateDir,
        instanceId,
        home,
      ).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "The folder of this Antigravity account could not be found.",
              cause,
            }),
        ),
      );
      if (
        instance.environment["ANTIGRAVITY_DATA_DIR"]?.trim() ||
        (!directories.privateCli && instance.config?.binaryPath?.trim())
      ) {
        for (const root of instanceRoots) own(root, instanceId);
      }
      const acp = path.join(directories.profile, "antigravity-acp");
      roots.push(acp);
      own(acp, instanceId);
      if (directories.privateCli) {
        roots.push(directories.cliDataDirectory);
        own(directories.cliDataDirectory, instanceId);
      }
    }
    // Removed instances no longer own an account, but their managed profiles retain usage.
    const profilesDirectory = path.join(host.paths.stateDir, "providers", "antigravity");
    const profiles = yield* fileSystem
      .readDirectory(profilesDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const profile of profiles) {
      if (/^[a-f0-9]{64}$/u.test(profile)) {
        roots.push(
          path.join(profilesDirectory, profile, "antigravity-acp"),
          path.join(profilesDirectory, profile, "antigravity-cli"),
        );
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
    // When we already have cached databases (from disk cache or a prior scan) and
    // the caller did not ask to wait, return cached totals immediately via stat-only
    // checks and refresh any changed databases in the background. On full scans,
    // decode once and filter by `windowStartMs` in memory instead of scanning twice.
    let files: FullScanResult["files"];
    let errors: FullScanResult["errors"];
    let refreshing = false;
    if (awaitRefresh !== true && cache.size > 0) {
      const quick = yield* readAntigravityUsage(dirs, windowStartMs, cache, {
        maxUncachedReads: 0,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      files = quick.files;
      errors = quick.errors;
      if (quick.needsRefresh) {
        refreshing = true;
        yield* runFullScan(dirs).pipe(Effect.asVoid, Effect.forkDetach);
      } else if (quick.changed) {
        yield* persistDiskCache.pipe(Effect.forkDetach);
      }
    } else {
      const full = yield* runFullScan(dirs);
      errors = full.errors;
      files =
        windowStartMs <= 0
          ? full.files
          : full.files.map((file) => ({
              ...file,
              records: file.records.filter((record) => record.timestampMs >= windowStartMs),
            }));
    }
    const scanned: ProviderUsageScan[] = [];
    for (const dir of conversationDirs) {
      const exists = yield* fileSystem
        .exists(dir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const failed = errors.some((error) => error === dir || error.startsWith(`${dir}${path.sep}`));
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
        files: !exists && !failed ? null : files.filter((file) => file.root === dir),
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
