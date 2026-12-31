// @effect-diagnostics-next-line nodeBuiltinImport:off - a plain stat is the cache fingerprint, as in the Antigravity reader.
import * as NodeFS from "node:fs";

import type { ProviderInstanceId } from "@t3tools/contracts";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type {
  ProviderUsageReader,
  ProviderUsageScan,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import type { SqlError } from "effect/sql/SqlError";

const MAX_CACHE_ENTRIES = 16;

const minTimestampOf = (records: readonly UsageRecord[]) => {
  let min = Infinity;
  for (const record of records) {
    if (record.timestampMs < min) min = record.timestampMs;
  }
  return min;
};

const recordsSince = (
  records: readonly UsageRecord[],
  minTimestampMs: number,
  windowStartMs: number,
): readonly UsageRecord[] =>
  windowStartMs <= 0 || minTimestampMs >= windowStartMs
    ? records
    : records.filter((record) => record.timestampMs >= windowStartMs);

const defaultCurrentUid = (): bigint | undefined =>
  typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;

const MACOS_UNKNOWN_UID = 99n;

const ownedByCurrentUser = (
  stat: { readonly uid: bigint },
  currentUid: bigint | undefined,
  platform: NodeJS.Platform,
) =>
  currentUid === undefined ||
  currentUid === 0n ||
  stat.uid === currentUid ||
  (platform === "darwin" && stat.uid === MACOS_UNKNOWN_UID);

/** A home may be a link the owner made; the folder it leads to must be the owner's as well. */
const isOwnDirectory = (dir: string, currentUid: bigint | undefined, platform: NodeJS.Platform) =>
  Effect.tryPromise(async () => {
    const link = await NodeFS.promises.lstat(dir, { bigint: true });
    if (!ownedByCurrentUser(link, currentUid, platform)) return false;
    const stat = await NodeFS.promises.stat(dir, { bigint: true });
    return stat.isDirectory() && ownedByCurrentUser(stat, currentUid, platform);
  }).pipe(Effect.orElseSucceed(() => false));

type SidecarCheck =
  | { readonly kind: "ok"; readonly stamp: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unsafe" };

const statMainDatabase = (
  file: string,
  currentUid: bigint | undefined,
  platform: NodeJS.Platform,
) =>
  Effect.tryPromise(async () => {
    const stat = await NodeFS.promises.lstat(file, { bigint: true });
    if (!stat.isFile() || !ownedByCurrentUser(stat, currentUid, platform)) return null;
    const identity = `${stat.dev}:${stat.ino}`;
    return { identity, stamp: `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
  }).pipe(Effect.orElseSucceed(() => null));

const statSidecar = (
  file: string,
  currentUid: bigint | undefined,
  platform: NodeJS.Platform,
): Effect.Effect<SidecarCheck> =>
  Effect.tryPromise(async (): Promise<SidecarCheck> => {
    try {
      const stat = await NodeFS.promises.lstat(file, { bigint: true });
      if (!stat.isFile() || !ownedByCurrentUser(stat, currentUid, platform)) {
        return { kind: "unsafe" };
      }
      // Our own read can create a zero-length WAL. It has no frames and
      // must pass the same file and owner checks as a populated one.
      if (file.endsWith("-wal") && stat.size === 0n) return { kind: "missing" };
      const identity = `${stat.dev}:${stat.ino}`;
      return {
        kind: "ok",
        stamp: `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      };
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT"
        ? { kind: "missing" }
        : { kind: "unsafe" };
    }
  }).pipe(Effect.orElseSucceed((): SidecarCheck => ({ kind: "unsafe" })));

interface DatabaseTarget {
  readonly dir: string;
  readonly database: string;
  readonly checkDirs?: readonly string[];
}

const fingerprintOf = (
  target: DatabaseTarget,
  currentUid: bigint | undefined,
  platform: NodeJS.Platform,
) =>
  Effect.gen(function* () {
    const dirs = target.checkDirs ?? [target.dir];
    for (const dir of dirs) {
      if (!(yield* isOwnDirectory(dir, currentUid, platform))) return null;
    }
    const [main, wal, shm, journal] = yield* Effect.all(
      [
        statMainDatabase(target.database, currentUid, platform),
        statSidecar(`${target.database}-wal`, currentUid, platform),
        statSidecar(`${target.database}-shm`, currentUid, platform),
        statSidecar(`${target.database}-journal`, currentUid, platform),
      ],
      { concurrency: 4 },
    );
    if (
      main === null ||
      wal.kind === "unsafe" ||
      shm.kind === "unsafe" ||
      journal.kind === "unsafe"
    ) {
      return null;
    }
    return {
      identity: main.identity,
      // Rows only ever change in these files. The `-shm` index is checked above but left out:
      // opening the database to read it writes there, so every scan would look like a change.
      stamp: `${main.stamp}/${wal.kind === "ok" ? wal.stamp : "-"}/${journal.kind === "ok" ? journal.stamp : "-"}`,
    };
  });

/** Database readers share the WAL-aware cache and coalesce concurrent refreshes per home. */
export function registryDatabaseUsage<Cursor>(source: {
  readonly provider: "devin" | "hermes";
  readonly name: string;
  readonly currentUid?: () => bigint | undefined;
  readonly database: (
    env: NodeJS.ProcessEnv,
  ) => Effect.Effect<DatabaseTarget | null, never, Path.Path>;
  readonly read: (
    database: string,
    previous?: { readonly cursor: Cursor; readonly records: readonly UsageRecord[] },
  ) => Effect.Effect<
    { readonly cursor: Cursor | null; readonly records: readonly UsageRecord[] },
    SqlError
  >;
}): ProviderUsageReader<AcpRegistrySettings, Path.Path> {
  const resolveUid = source.currentUid ?? defaultCurrentUid;
  interface CachedRead {
    readonly fingerprint: string;
    readonly identity: string;
    readonly minTimestampMs: number;
    readonly records: readonly UsageRecord[];
    readonly cursor: Cursor | null;
  }

  const cache = new Map<string, CachedRead>();
  const inFlight = new Map<string, Deferred.Deferred<Result.Result<CachedRead, unknown>>>();
  const remember = (database: string, entry: CachedRead) => {
    cache.delete(database);
    cache.set(database, entry);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  const refreshDatabase = (
    target: DatabaseTarget,
    fingerprint: { identity: string; stamp: string },
    currentUid: bigint | undefined,
    platform: NodeJS.Platform,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { database } = target;
        const key = database + "\0" + fingerprint.identity;
        const existing = inFlight.get(key);
        if (existing !== undefined) return yield* restore(Deferred.await(existing));
        const deferred = Deferred.makeUnsafe<Result.Result<CachedRead, unknown>>();
        inFlight.set(key, deferred);
        yield* Effect.gen(function* () {
          const previous = cache.get(database);
          const resumeFrom =
            previous?.cursor != null && previous.identity === fingerprint.identity
              ? { cursor: previous.cursor, records: previous.records }
              : undefined;
          const read = yield* source.read(database, resumeFrom).pipe(Effect.result);
          if (Result.isSuccess(read)) {
            const after = yield* fingerprintOf(target, currentUid, platform);
            const entry = {
              ...read.success,
              identity: fingerprint.identity,
              fingerprint: fingerprint.stamp,
              minTimestampMs: minTimestampOf(read.success.records),
            };
            // Kept under the stamp from before the read. After a commit during it the next scan
            // sees another one, and goes on from the cursor instead of from the first row.
            if (after?.identity === fingerprint.identity) remember(database, entry);
            return Result.succeed(entry);
          }
          return Result.fail(read.failure);
        }).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              inFlight.delete(key);
              return Deferred.done(deferred, exit);
            }),
          ),
          Effect.forkDetach,
        );
        return yield* restore(Deferred.await(deferred));
      }),
    );
  return {
    kind: "scan",
    provider: source.provider,
    scan: Effect.fn(`${source.provider}UsageReader.scan`)(function* ({
      instances,
      filterInstanceIds,
      windowStartMs,
      awaitRefresh,
      settings,
    }) {
      const scans: ProviderUsageScan[] = [];
      const stores = new Map<
        string,
        {
          target: DatabaseTarget;
          instance: (typeof instances)[number];
          ids: ProviderInstanceId[];
        }
      >();
      const currentUid = resolveUid();
      const platform = yield* HostProcess.Platform;
      for (const instance of instances) {
        if (instance.config?.agentId !== source.provider) continue;
        const target = yield* source.database(instance.environment);
        if (target === null) continue;
        const shared = stores.get(target.database);
        if (shared) shared.ids.push(instance.instanceId);
        else stores.set(target.database, { target, instance, ids: [instance.instanceId] });
      }
      for (const { target, instance, ids } of stores.values()) {
        if (filterInstanceIds && !ids.some((id) => filterInstanceIds.has(id))) continue;
        const { dir, database } = target;
        // The account column shows this; without it the page falls back to the instance id.
        const displayName =
          instance.displayName?.trim() ||
          settings.providerInstances?.[instance.instanceId]?.displayName?.trim() ||
          source.name;
        const identity = {
          dir,
          instanceId: instance.instanceId,
          displayName,
          ...(ids.length > 1 ? { instanceIds: ids } : {}),
        };
        const fingerprint = yield* fingerprintOf(target, currentUid, platform);
        if (fingerprint === null) {
          cache.delete(database);
          if (!filterInstanceIds || filterInstanceIds.has(instance.instanceId))
            scans.push({ dir, instanceId: instance.instanceId, displayName, files: null });
          continue;
        }
        const previous = cache.get(database);
        const cached = previous?.identity === fingerprint.identity ? previous : undefined;
        if (cached !== undefined && cached.fingerprint === fingerprint.stamp) {
          scans.push({
            ...identity,
            files: [
              {
                path: database,
                records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
              },
            ],
          });
          continue;
        }
        if (!awaitRefresh) {
          yield* refreshDatabase(target, fingerprint, currentUid, platform).pipe(
            Effect.asVoid,
            Effect.forkDetach,
          );
          scans.push({
            ...identity,
            refreshing: true as const,
            files:
              cached === undefined
                ? []
                : [
                    {
                      path: database,
                      records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
                    },
                  ],
          });
          continue;
        }
        const read = yield* refreshDatabase(target, fingerprint, currentUid, platform);
        if (Result.isFailure(read)) {
          scans.push({
            ...identity,
            status: "partial",
            message: `${source.name}'s usage history could not be read.`,
            files:
              cached === undefined
                ? []
                : [
                    {
                      path: database,
                      records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
                    },
                  ],
          });
          continue;
        }
        scans.push({
          ...identity,
          files: [
            {
              path: database,
              records: recordsSince(
                read.success.records,
                read.success.minTimestampMs,
                windowStartMs,
              ),
            },
          ],
        });
      }
      return scans;
    }),
  };
}
