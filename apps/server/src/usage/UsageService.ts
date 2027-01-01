/**
 * UsageService - reads every driver's usage history and returns priced usage
 * buckets.
 *
 * Each built-in driver with a `usage` reader contributes its sources, including
 * work driven outside SSHCode. A `transcripts` reader names JSONL directories
 * that this service streams itself; a `scan` reader reads its own sources.
 *
 * JSONL transcripts are append-only, so parsed records are memoised per file by
 * identity, size, mtime and ctime. A cold 30-day scan of ~1.4 GB lands around 2-3 seconds; warm
 * scans only reparse files that changed, and a file that merely grew resumes
 * from its cached parse position so only the appended bytes are read.
 *
 * A scan reader with a slow source (an account API) may answer from its own
 * cache and mark itself `refreshing` while a background refresh runs;
 * `awaitRefresh` waits for that refresh instead.
 *
 * @module UsageService
 */
import * as NodeOS from "node:os";
import { lock } from "proper-lockfile";

import {
  MODELSCOPE_QWEN_HOME_DIR_NAME,
  ModelSelection,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageContributors,
  type UsageContributorsInput,
  type UsageSource,
  type UsagePricing,
  UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import { modelScopeBuiltInInstances } from "../provider/ProviderInstanceRegistryHydration.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  EMPTY_TOTALS,
  type ProviderUsageInstance,
  type TranscriptUsageFormat,
  type UsageRecord,
  type UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import { claudeUsageFormat } from "../provider/Drivers/claudeUsage.ts";
import { codexSpeed } from "../provider/Drivers/codexUsage.ts";
import {
  aggregateContributors,
  contributorSamples,
  type ContributorTurn,
  withoutOwnCount,
} from "./usageContributors.ts";
import { resolveModelAliases, UsageAggregator } from "./usageAggregation.ts";
import { createUsageAttribution, type UsageAccountBinding } from "./usageAttribution.ts";
import { claudeSidechain } from "./usageSessionDetails.ts";
import {
  createOverrideRateTable,
  priceUsage,
  isUnlistedModel,
  parseRateTable,
  type PricedRecord,
  type RateTable,
} from "./usagePricing.ts";
import {
  isCompressedTranscript,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readFileFingerprint,
  readTranscriptRecords,
  readZstdContentSize,
  type TranscriptFile,
} from "./usageTranscriptReader.ts";
import {
  dedupeWithinFile,
  isLaterRead,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  mergeCachedFile,
  missingUsageRecords,
  pruneScanCache,
  readScanCache,
  SCAN_CACHE_FILE_NAME,
  settleEntry,
  type CachedFile,
  type ScanCache,
  type ScanCacheDocument,
} from "./usageScanCache.ts";
import { aliasRecord, type ThreadUsageSource } from "./threadUsageAggregation.ts";

// These are the settings used by usageInstances, the scan readers and pricing.
// In particular, dismissing a tip or changing editors must not discard a saved summary.
const encodeUnknownJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const usageSettingsKey = (settings: ServerSettingsValue) =>
  encodeUnknownJsonSync([
    settings.providerInstances,
    settings.cursorKeychainUsageEnabled,
    settings.usagePriceOverrides,
    settings.usageModelAliases,
  ]);

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Rates move rarely; a day-old table keeps the page working offline. */
const RATES_TTL_MS = 24 * 60 * 60 * 1000;

/** An explicit refresh ignores the TTL, but not a table fetched this recently. */
const RATES_REFRESH_FLOOR_MS = 60 * 1000;
const USAGE_SUMMARY_FRESH_MS = 15_000;
const USAGE_SUMMARY_CACHE_SIZE = 8;
// The wall clock can move backwards. Never keep serving a future reading as fresh
// while waiting for the clock to catch up.
const isFresh = (now: number, at: number, ttl: number) => now >= at && now - at < ttl;
const StoredReading = Schema.Struct({
  digest: Schema.String,
  summary: UsageSummary,
  untilTime: Schema.optional(Schema.String),
});
// Two usage ranges can be open together. Keep both
// previews in the same atomic write, with the newest still readable by older servers.
const StoredUsageSummary = Schema.fromJsonString(
  Schema.Struct({ ...StoredReading.fields, other: Schema.optional(StoredReading) }),
);
const decodeStoredUsageSummary = Schema.decodeUnknownEffect(StoredUsageSummary);
const encodeStoredUsageSummary = Schema.encodeEffect(StoredUsageSummary);
const completeReading = ({ sources }: UsageSummary) =>
  sources.length > 0 && !sources.some((source) => source.refreshing === true);

/**
 * Files are filtered by mtime before opening. The slack covers a session whose
 * last write lands just before local midnight on the window's first day.
 */
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The longest window the UI offers, 90 days, plus its `MTIME_SLACK_MS`, rounded
 * up. Older entries are pruned.
 */
const CACHE_RETENTION_DAYS = 92;
/** How long a chat-usage corpus answers without a new scan. */
export const THREAD_RECORDS_FRESH_MS = 3 * 60_000;
/** Past this age a corpus is not shown while its refresh runs. */
export const THREAD_RECORDS_MAX_STALE_MS = 30 * 60_000;
/**
 * How long the in-memory parsed transcript corpus (`fileCache` and
 * `latestThreadRecords`) stays resident after the last scan or chat-usage read.
 * Once flushed to disk, releasing it reclaims hundreds of megabytes on
 * transcript-heavy machines; the next read reloads the compact JSON cache lazily.
 */
export const USAGE_CORPUS_IDLE_TTL_MS = 10 * 60_000;
const EMPTY_DETAILS = [] as const;

/** Transcripts parsed at once. More gains little once the disk stays busy. */
const TRANSCRIPT_READ_CONCURRENCY = 4;
/** Transcript directories walked at once; file parses still share `TRANSCRIPT_READ_CONCURRENCY`. */
const TRANSCRIPT_DIR_CONCURRENCY = 4;
/**
 * Kimi stores transcripts only in `<workspace>/<session>/wire.jsonl` and
 * `<workspace>/<session>/agents/<agent>/wire.jsonl`. Skipping its auxiliary
 * session subdirectories avoids thousands of empty `readdir` calls per scan.
 */
const KIMI_SKIP_DIR_NAMES: ReadonlySet<string> = new Set([
  ".index-cache",
  ".index-dirty",
  "blobs",
  "file-history",
  "logs",
  "notifications",
  "notify",
  "tasks",
  "tool-results",
]);

/** The transcript readers, in driver order. */
const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

/** The scan readers, in driver order. */
const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

/** Transcript formats by provider, for decoding the persisted scan cache. */
const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);

/** One transcript directory to scan. */
interface TranscriptSource {
  readonly instanceIds: ProviderInstanceId[];
  readonly instanceId?: string;
  readonly displayName?: string;
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly fileName?: string;
}

/** On-disk shape of the rate snapshot. */
const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);
const encodeRatesCache = Schema.encodeEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);

/** The scan cache is narrowed by hand in `usageScanCache`, so JSON is enough here. */
const ScanCacheJson = Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>);
/** How often the scan cache is written while transcripts keep changing. */
const SCAN_CACHE_SAVE_EVERY_MS = 60_000;
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
/** Keep identical responses within one file, and count moved copies only once. */
function occurrenceKey(record: UsageRecord, occurrences: Map<string, number>) {
  const key = encodeUsageRecordKey([
    record.provider,
    record.sessionId,
    record.timestampMs,
    record.model,
    record.totals,
  ]);
  const occurrence = (occurrences.get(key) ?? 0) + 1;
  occurrences.set(key, occurrence);
  return key + ":" + occurrence;
}

const decodeModelSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
/** The speed a stored model selection asks for: a Codex service tier, or Claude's fast mode. */
const requestedSpeed = (selection: string) =>
  codexSpeed(getCodexServiceTierOptionValue(Option.getOrNull(decodeModelSelection(selection))));

const transcriptProviders = new Map<string, UsageProviderKind>(
  transcriptReaders.map(({ driver, reader }) => [driver.driverKind, reader.provider]),
);

const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

/**
 * Cached paths by the file identity their provider's format names, keyed with
 * the provider so two formats' identities cannot collide.
 */
function cachedPathsByIdentity(cache: ScanCache): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  for (const [filePath, entry] of cache) {
    const identity = transcriptFormats.get(entry.provider)?.fileIdentity?.(filePath);
    if (identity === undefined) continue;
    const key = entry.provider + "\0" + identity;
    const existing = paths.get(key);
    if (existing === undefined) paths.set(key, [filePath]);
    else existing.push(filePath);
  }
  return paths;
}

/** Providers whose format lets one session's records appear in several files. */
const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

/**
 * Sessions of `sharedSessionProviders` with records in more than one file,
 * such as a rollout that moved after it was read. Only these need cross-file
 * dedupe keys: within one file the occurrence count already keeps every key
 * unique, so keying the rest would only build and hash a string for each of
 * their records.
 */
function sharedSessions(files: readonly { readonly records: readonly UsageRecord[] }[]) {
  const firstFile = new Map<string, number>();
  const shared = new Map<UsageProviderKind, Set<string>>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const key = provider + "\0" + sessionId;
      const first = firstFile.get(key);
      if (first === undefined) firstFile.set(key, index);
      else if (first !== index) {
        const sessions = shared.get(provider) ?? new Set<string>();
        sessions.add(sessionId);
        shared.set(provider, sessions);
      }
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({ sources: Schema.Record(Schema.String, CachedSource) }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readContributors: (
      input: UsageContributorsInput,
    ) => Effect.Effect<UsageContributors, UsageReadError>;
    readonly readSummary: (
      input: UsageSummaryInput,
      options?: { readonly preferCached?: boolean },
    ) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly readThreadRecords: Effect.Effect<
      {
        readonly sources: readonly ThreadUsageSource[];
        readonly rates: RateTable;
        readonly priceOverrides: RateTable;
        readonly modelAliases: ReadonlyMap<string, string>;
        readonly partial: boolean;
        readonly refreshing?: true;
        readonly cacheVersion?: number;
      },
      UsageReadError
    >;
    /**
     * Scoped chat-usage read: scans only the sources used by `instanceIds`, and
     * when `preferCached` is set and `awaitRefresh` is false, answers immediately
     * from the last cached corpus with `refreshing: true` while refreshing.
     */
    readonly readThreadRecordsFor?: (options: {
      readonly instanceIds: ReadonlySet<ProviderInstanceId>;
      readonly preferCached?: boolean;
      readonly awaitRefresh?: boolean;
    }) => Effect.Effect<
      {
        readonly sources: readonly ThreadUsageSource[];
        readonly rates: RateTable;
        readonly priceOverrides: RateTable;
        readonly modelAliases: ReadonlyMap<string, string>;
        readonly partial: boolean;
        readonly refreshing?: true;
        readonly cacheVersion?: number;
      },
      UsageReadError
    >;
    /** Refetches the rate table ahead of its TTL. See `ensureRates`. */
    readonly refreshRates: Effect.Effect<UsagePricing>;
    /** Monotonic counter bumped whenever a full usage refresh completes, invalidating downstream caches. */
    readonly threadUsageCacheVersion?: Effect.Effect<number, UsageReadError>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const hostEnvironment = yield* HostProcess.Environment;
  // The readers yield their own services; scans run them against this context.
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  let cacheDirty = false;
  let scanCacheSavedAt = -Infinity;
  let lastKnownScanCacheStamp: string | null = null;
  /** Where the entries lie in the file `lastKnownScanCacheStamp` names, once this server wrote it. */
  let savedRanges: ScanCacheDocument["ranges"] | undefined;
  const serviceScope = yield* Effect.scope;
  const scanCacheLoadLock = yield* Semaphore.make(1);
  let scanCacheLoaded = false;
  let activeCorpusUsers = 0;
  let corpusGeneration = 0;
  let idleReleaseFiber: Fiber.Fiber<void> | undefined;
  let releaseCorpusMemory: Effect.Effect<void> = Effect.void;
  const cancelIdleRelease = Effect.suspend(() => {
    const fiber = idleReleaseFiber;
    idleReleaseFiber = undefined;
    return fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);
  });
  const scheduleIdleRelease = Effect.gen(function* () {
    yield* cancelIdleRelease;
    if (activeCorpusUsers > 0) return;
    const generation = corpusGeneration;
    const fiber = yield* Effect.sleep(Duration.millis(USAGE_CORPUS_IDLE_TTL_MS)).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          activeCorpusUsers === 0 && corpusGeneration === generation
            ? releaseCorpusMemory
            : Effect.void,
        ),
      ),
      Effect.ignoreCause,
      Effect.forkIn(serviceScope),
    );
    idleReleaseFiber = fiber;
  });
  const withCorpusUse = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        activeCorpusUsers += 1;
        corpusGeneration += 1;
        yield* cancelIdleRelease;
        return yield* restore(effect).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              activeCorpusUsers = Math.max(0, activeCorpusUsers - 1);
              return activeCorpusUsers === 0 ? scheduleIdleRelease : Effect.void;
            }),
          ),
        );
      }),
    );
  const isWithinDirectory = (filePath: string, dir: string) => {
    if (
      path.sep === "/" &&
      dir.startsWith("/") &&
      filePath.startsWith("/") &&
      !filePath.includes("/../") &&
      !dir.includes("/../")
    ) {
      if (filePath === dir) return true;
      const prefix = dir.endsWith("/") ? dir : dir + "/";
      return filePath.startsWith(prefix);
    }
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const summaryCachePath = path.join(config.stateDir, "usage-last-summary.json");
  const summaryKeyEncoder = new TextEncoder();
  const hashSummaryKey = (key: string) =>
    crypto
      .digest("SHA-256", summaryKeyEncoder.encode(key))
      .pipe(Effect.map((digest) => Buffer.from(digest).toString("hex")));
  // Usage is opened on demand. Read the previous summary only when the first
  // matching dashboard request needs it, without adding server startup I/O.
  const readStoredUsageSummary = yield* Effect.cached(
    fileSystem
      .readFileString(summaryCachePath)
      .pipe(Effect.flatMap(decodeStoredUsageSummary), Effect.option),
  );
  const legacyScanCachePaths = LEGACY_SCAN_CACHE_FILE_NAMES.map((name) =>
    path.join(config.stateDir, name),
  );
  const writeCacheFile = (filePath: string, contents: string | Uint8Array) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  let ratesUnreachableAtMs: number | null = null;
  let ratesDiskRead = false;
  interface Reading {
    readonly summary: UsageSummary;
    readonly untilTime: string | undefined;
  }
  const completedSummaries = new Map<
    string,
    Reading & { readonly completedAt: number; readonly scanId: number }
  >();
  let summaryGeneration = 0;
  let threadUsageVersion = 0;
  let threadSettingsKey: string | undefined;
  let threadCacheGeneration = 0;
  let invalidateThreadRecordsCache: Effect.Effect<void> = Effect.void;
  let nextSummaryScanId = 0;
  let latestCompleteScanId = 0;
  let summariesDirty = false;
  // One fetch at a time. A burst of refreshes from several clients waits on
  // the first fetch and then sees a table young enough to skip its own.
  const ratesLock = yield* Semaphore.make(1);

  // A cached read can arrive while the first refresh is still looking on disk.
  // Share that read without joining the network request that follows it.
  const ratesDiskLock = yield* Semaphore.make(1);
  const readSavedRates = (retryMissing: boolean) =>
    ratesDiskLock.withPermit(
      Effect.gen(function* () {
        if (ratesFetchedAtMs !== null || (ratesDiskRead && !retryMissing)) return;
        const fromDisk = yield* fileSystem.readFileString(ratesCachePath).pipe(
          Effect.flatMap((raw) => decodeRatesCache(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
        ratesDiskRead = true;
        if (fromDisk === null) return;
        const parsed = parseRateTable(fromDisk.document);
        if (parsed.size === 0) return;
        rates = parsed;
        ratesFetchedAtMs = fromDisk.fetchedAtMs;
        ratesStatus = "cached";
      }),
    );
  const ensureRatesFromDiskOnly = Effect.suspend(() =>
    ratesDiskRead ? Effect.void : readSavedRates(false),
  );

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  /** Without internet each try can take ten seconds, and every read of the page waits in line for it. */
  const ratesJustUnreachable = (now: number) =>
    ratesUnreachableAtMs !== null && isFresh(now, ratesUnreachableAtMs, RATES_REFRESH_FLOOR_MS);

  /**
   * Loads the LiteLLM rate table, preferring a fresh copy and falling back to
   * the on-disk snapshot. With neither, every model reports as unpriced rather
   * than the page failing. `force` refetches inside the TTL so a model that
   * LiteLLM added since the last fetch gets priced now.
   */
  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs === null) yield* readSavedRates(true);
    if (ratesFetchedAtMs !== null && isFresh(now, ratesFetchedAtMs, maxAgeMs)) return;

    if (!force && ratesJustUnreachable(now)) return;

    const fetched = yield* httpClient.get(LITELLM_RATES_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    // An answer without a single price is no better than none.
    const parsed: RateTable = fetched === null ? new Map() : parseRateTable(fetched);
    ratesUnreachableAtMs = parsed.size === 0 ? yield* Clock.currentTimeMillis : null;
    if (parsed.size === 0) {
      // The refresh failed; whatever we are serving is now past its TTL and
      // must not keep claiming to be fresh.
      if (rates.size > 0) ratesStatus = "cached";
      if (fetched !== null)
        yield* Effect.logWarning("The public price table was read but lists no prices", {
          source: LITELLM_RATES_URL,
        });
      return;
    }

    rates = parsed;
    ratesFetchedAtMs = now;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, at most once per RATES_REFRESH_FLOOR_MS so an offline server does not refetch every
  // scan. Without any table, the scan's own load already retried.
  const checkedUnlistedModels = new Set<string>();
  let unlistedRefreshAtMs: number | null = null;
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    if (ratesFetchedAtMs === null) return;
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    const startedAtMs = yield* Clock.currentTimeMillis;
    if (
      unlistedRefreshAtMs !== null &&
      isFresh(startedAtMs, unlistedRefreshAtMs, RATES_REFRESH_FLOOR_MS)
    )
      return;
    if (ratesJustUnreachable(startedAtMs)) return;
    unlistedRefreshAtMs = startedAtMs;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || !isFresh(now, ratesFetchedAtMs, RATES_REFRESH_FLOOR_MS))
      return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.flatMap(() => {
      // Pull-to-refresh and the Usage toolbar both refresh rates before they
      // request a summary. A previous scan must not satisfy that request.
      summaryGeneration++;
      completedSummaries.clear();
      lastCompletedFullScan = undefined;
      return invalidateThreadRecordsCache.pipe(Effect.as(pricing()));
    }),
    Effect.withSpan("UsageService.refreshRates"),
  );

  // A settings failure must not silently discard custom rates or transcript homes.
  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Check on demand, including before serving a cached chat total. A price,
  // alias or provider home change must take effect before the next corpus TTL.
  const readThreadSettings = readSettings.pipe(
    Effect.tap((settings) => {
      const key = usageSettingsKey(settings);
      const changed = threadSettingsKey !== undefined && threadSettingsKey !== key;
      threadSettingsKey = key;
      return changed ? invalidateThreadRecordsCache : Effect.void;
    }),
  );

  const modelScopeHome = path.join(config.stateDir, MODELSCOPE_QWEN_HOME_DIR_NAME);

  /**
   * Every instance of `driver` with its decoded config, or none when it does
   * not decode. Disabled accounts still have history. An unconfigured default
   * slot runs with default config, just as it does in the provider registry.
   * So does the built-in ModelScope instance, which settings never list; it
   * has history once its own home exists.
   */
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const entries: Array<
      readonly [
        ProviderInstanceId,
        Pick<ProviderInstanceConfig, "config" | "displayName" | "environment">,
        boolean,
      ]
    > = Object.entries(settings.providerInstances)
      .filter(([, instance]) => instance.driver === driver.driverKind)
      .map(([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const);
    if (!Object.hasOwn(settings.providerInstances, driver.driverKind)) {
      entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    }
    for (const [id, instance] of Object.entries(modelScopeBuiltInInstances(modelScopeHome))) {
      if (instance.driver !== driver.driverKind || Object.hasOwn(settings.providerInstances, id))
        continue;
      if (yield* fileSystem.exists(modelScopeHome).pipe(Effect.orElseSucceed(() => false)))
        entries.push([ProviderInstanceId.make(id), instance, true]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          ...(instance.displayName ? { displayName: instance.displayName } : {}),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  /** Resolves every transcript directory the usage readers point at. */
  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    filterInstanceIds?: ReadonlySet<ProviderInstanceId>,
  ) {
    const warmDir = path.join(config.stateDir, "claude-keep-warm");
    const dirs: Array<TranscriptSource> = [];
    if (
      filterInstanceIds === undefined &&
      ((yield* fileSystem.exists(warmDir).pipe(Effect.orElseSucceed(() => false))) ||
        fileCache.keys().some((file) => isWithinDirectory(file, warmDir)))
    ) {
      dirs.push({
        provider: "claude",
        instanceIds: [],
        displayName: "Claude keep-warm",
        format: claudeUsageFormat,
        dir: warmDir,
        volumeId: yield* Effect.promise(() => readDirectoryVolumeId(warmDir)),
        fileName: "usage.jsonl",
      });
    }
    // Keep driver order for shared directories, even when a slower disk replies last.
    const homes = yield* Effect.forEach(
      transcriptReaders,
      Effect.fnUntraced(function* ({ driver, reader }) {
        const instances = yield* usageInstances(driver, settings);
        if (
          filterInstanceIds !== undefined &&
          !instances.some((instance) => filterInstanceIds.has(instance.instanceId))
        ) {
          return [];
        }
        return yield* Effect.forEach(instances, (instance) =>
          reader.directories(instance).pipe(
            Effect.map((directories) =>
              directories.map((directory) => ({
                ...directory,
                provider: reader.provider,
                format: reader.format,
                instanceId: instance.instanceId,
                displayName: instance.displayName ?? driver.metadata.displayName,
              })),
            ),
          ),
        );
      }),
      { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
    );
    const directories = homes.flat(2);
    if (filterInstanceIds !== undefined) {
      // A database-only chat has no files in the shared transcript cache. Load
      // it only once a requested instance names a directory, before resolving
      // aliases and retained history for all accounts sharing that directory.
      if (!directories.some(({ instanceId }) => filterInstanceIds.has(instanceId))) return [];
      yield* ensureScanCacheLoaded;
    }
    const resolved = yield* Effect.forEach(
      directories,
      Effect.fnUntraced(function* ({ dir: directory, provider, ...rest }) {
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        // Keep canonical paths and source fingerprints stable after root cleanup,
        // including aliases and clients merging pre-cleanup environment summaries.
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        return { ...rest, provider, sourceKey, dir, currentVolumeId };
      }),
      { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
    );
    const seen = new Map<string, TranscriptSource>();
    for (const {
      dir,
      provider,
      format,
      fileName,
      instanceId,
      displayName,
      sourceKey,
      currentVolumeId,
    } of resolved) {
      const previous = sourceCache.get(sourceKey);
      // Retained history matters only when an existing home moved to a new volume.
      const hasRetainedHistory =
        previous?.dir === dir &&
        previous.volumeId !== currentVolumeId &&
        fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              entry.mtimeMs >= retentionCutoffMs &&
              entry.records.length + entry.tailRecords.length > 0 &&
              isWithinDirectory(filePath, dir),
          );
      // A recreated directory still reports the retained history under its old identity.
      const volumeId =
        previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
          ? previous.volumeId || currentVolumeId
          : currentVolumeId;
      if (previous?.dir !== dir || previous.volumeId !== volumeId) {
        sourceCache.set(sourceKey, { dir, volumeId });
        cacheDirty = true;
      }
      const key = `${provider}\0${dir}`;
      const shared = seen.get(key);
      if (shared) {
        shared.instanceIds.push(instanceId);
        continue;
      }
      const source: TranscriptSource = {
        instanceIds: [instanceId],
        instanceId,
        displayName,
        provider,
        format,
        dir,
        volumeId,
        ...(fileName === undefined ? {} : { fileName }),
      };
      seen.set(key, source);
      dirs.push(source);
    }
    return filterInstanceIds === undefined
      ? dirs
      : dirs.filter((source) => source.instanceIds.some((id) => filterInstanceIds.has(id)));
  });

  /**
   * Loads the persisted scan cache whenever the in-memory corpus is cold (at
   * startup or after an idle release). Serialized with `scanCacheLoadLock` so
   * concurrent readers await a single load instead of cold-scanning against an
   * empty cache.
   */
  const ensureScanCacheLoaded = scanCacheLoadLock.withPermit(
    Effect.gen(function* () {
      if (scanCacheLoaded) return;
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => readScanCache(raw, transcriptFormats)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      // A concurrent writer can replace the file while we decode. Remember
      // only the stamp from before the read so the next write merges its changes.
      const stamp = yield* Effect.promise(() => readFileFingerprint(scanCachePath));
      let document = yield* readDocument(scanCachePath);
      lastKnownScanCacheStamp = document === null ? null : stamp;
      savedRanges = undefined;
      if (document === null) {
        for (const legacyPath of legacyScanCachePaths) {
          document = yield* readDocument(legacyPath);
          if (document !== null) break;
        }
        // Write the migrated cache to its own file on the next scan.
        cacheDirty = document !== null;
      }
      if (document !== null) {
        for (const [path, entry] of document.cache) {
          fileCache.set(path, entry);
        }
        const sources = decodeCachedSources(document.header);
        if (Option.isSome(sources)) {
          for (const [key, source] of Object.entries(sources.value.sources))
            sourceCache.set(key, source);
        }
      }
      scanCacheLoaded = true;
    }),
  );

  const writeScanCache = makeScanCacheWriter();
  // Scans with different windows can finish together; serializing the writes
  // keeps an older snapshot from landing after a newer one.
  const persistLock = yield* Semaphore.make(1);

  const mergePersistedCache = Effect.gen(function* () {
    // Do not overwrite saved history after a transient read failure. A corrupt
    // document can still be replaced by the current instance's valid snapshot.
    const raw = yield* fileSystem.readFileString(scanCachePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (raw === null) return;
    const document = yield* readScanCache(raw, transcriptFormats, { mergingInto: fileCache }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (document === null) return;
    const heldIdentities = cachedPathsByIdentity(fileCache);
    for (const [filePath, entry] of document.cache) {
      const current = fileCache.get(filePath);
      if (current === undefined) {
        // A transcript that moved continues under its new path here. The saved
        // copy at its old path must not return beside it as deleted history.
        const identity = transcriptFormats.get(entry.provider)?.fileIdentity?.(filePath);
        if (identity !== undefined && heldIdentities.has(entry.provider + "\0" + identity))
          continue;
        fileCache.set(filePath, entry);
      } else {
        fileCache.set(filePath, mergeCachedFile(current, entry));
      }
    }
    const sources = decodeCachedSources(document.header);
    if (Option.isSome(sources)) {
      for (const [key, source] of Object.entries(sources.value.sources))
        if (!sourceCache.has(key)) sourceCache.set(key, source);
    }
    const now = yield* Clock.currentTimeMillis;
    pruneScanCache(fileCache, now - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  });

  // The dirty flag is cleared before encoding, so a change while the write is
  // in flight marks it dirty again. A failed write restores the flag, so the
  // next persist retries instead of leaving disk stale. A cache we cannot
  // write is a slower next start, not a failed read.
  //
  // The scan cache is one document of tens of megabytes, joined and written whole, so while
  // agents keep writing transcripts it is saved once a minute. `flush` saves it now.
  const persistCaches = Effect.fnUntraced(
    function* (flush: boolean) {
      if (summariesDirty) {
        summariesDirty = false;
        // Two scans can finish in reverse order. Keep the newest requests first.
        const readings = [...completedSummaries]
          .filter(([, reading]) => completeReading(reading.summary))
          .sort(([, a], [, b]) => b.scanId - a.scanId)
          .slice(0, 2);
        yield* Effect.forEach(readings, ([key, { summary, untilTime }]) =>
          hashSummaryKey(key).pipe(Effect.map((digest) => ({ digest, summary, untilTime }))),
        ).pipe(
          Effect.flatMap(([latest, other]) =>
            latest === undefined
              ? Effect.void
              : encodeStoredUsageSummary({ ...latest, other }).pipe(
                  Effect.flatMap((contents) => writeCacheFile(summaryCachePath, contents)),
                ),
          ),
          Effect.ignore,
        );
      }
      const now = yield* Clock.currentTimeMillis;
      if (cacheDirty && (flush || !isFresh(now, scanCacheSavedAt, SCAN_CACHE_SAVE_EVERY_MS))) {
        cacheDirty = false;
        scanCacheSavedAt = now;
        let compromised = false;
        yield* Effect.acquireUseRelease(
          Effect.tryPromise(() =>
            lock(scanCachePath, {
              realpath: false,
              retries: { retries: 40, factor: 1, minTimeout: 25, maxTimeout: 25 },
              onCompromised: () => {
                compromised = true;
              },
            }),
          ),
          () =>
            Effect.gen(function* () {
              // Servers sharing this home must merge under the same filesystem lock;
              // skip re-reading and parsing our own cache when no other process wrote it.
              const diskStamp = yield* Effect.promise(() => readFileFingerprint(scanCachePath));
              if (diskStamp !== null && diskStamp !== lastKnownScanCacheStamp) {
                yield* mergePersistedCache;
              }
              const ranges = diskStamp === lastKnownScanCacheStamp ? savedRanges : undefined;
              const previous =
                ranges === undefined
                  ? undefined
                  : yield* fileSystem.readFile(scanCachePath).pipe(
                      Effect.map((bytes) => ({ bytes, ranges })),
                      Effect.orElseSucceed(() => undefined),
                    );
              const document = yield* writeScanCache(
                fileCache,
                { sources: Object.fromEntries(sourceCache) },
                previous,
              );
              if (compromised) {
                cacheDirty = true;
                return;
              }
              yield* writeCacheFile(scanCachePath, document.bytes);
              savedRanges = document.ranges;
              lastKnownScanCacheStamp = yield* Effect.promise(() =>
                readFileFingerprint(scanCachePath),
              );
            }),
          (release) => Effect.promise(() => release()).pipe(Effect.ignore),
        ).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              cacheDirty = true;
            }),
          ),
        );
      }
    },
    persistLock.withPermit,
    Effect.withSpan("UsageService.persistCaches"),
  );

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  /** Writes dirty caches in the background, after the summary that dirtied them answers. */
  const schedulePersist = Effect.forkDetach(persistCaches(false)).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  /** Waits for every write scheduled so far and makes one that was put off, as a restart needs. */
  const awaitPersisted = Effect.gen(function* () {
    yield* Fiber.awaitAll([...pendingPersists]);
    if (cacheDirty) yield* persistCaches(true);
  });
  // A write still running when the service shuts down finishes first, so the
  // next start does not lose the last scan.
  yield* Effect.addFinalizer(() => awaitPersisted);

  // The dashboard asks for two date ranges together. They walk different sets
  // of files, but can share a parse until its directory publishes in walk order.
  // A replacement, append or different resume point needs its own read.
  interface PendingParse {
    readonly file: TranscriptFile;
    readonly provider: UsageProviderKind;
    readonly base: CachedFile | undefined;
    readonly result: ReturnType<typeof readTranscriptRecords>;
  }
  const pendingParses = new Map<string, PendingParse>();

  /**
   * Parses one transcript, reusing the cached result when it is unchanged.
   *
   * A file that only grew re-parses from the cached position, so an actively
   * written multi-hundred-megabyte rollout costs its appended bytes per scan
   * rather than a full re-read. The reader verifies the position's guard bytes
   * and silently restarts from byte 0 when they no longer match.
   *
   * A fresh parse comes back as `update` for the caller to cache, with the
   * entry it was built from. Reads run concurrently, and the caller stores
   * updates in walk order rather than completion order: saved records of
   * deleted transcripts aggregate in cache order, where the first copy of a
   * duplicate wins.
   *
   * `movedFrom` is the saved parse of this file at its previous path. It
   * stands in for this path's own entry: an unchanged move only re-keys it, a
   * grown one resumes from it, and anything else re-parses this file whole.
   * The update names it so the caller drops the old path.
   */
  const readFileRecords = (
    file: TranscriptFile,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
    started: PendingParse[],
    movedFrom?: { readonly path: string; readonly entry: CachedFile },
  ): Effect.Effect<{
    readonly records: readonly UsageRecord[];
    readonly failed?: true;
    readonly update?: {
      readonly entry: CachedFile;
      readonly replaces: CachedFile | undefined;
      readonly movedFrom?: { readonly path: string; readonly entry: CachedFile };
    };
  }> =>
    Effect.gen(function* () {
      const { path: filePath, size, mtimeMs, fileId, ctimeMs } = file;
      const own = fileCache.get(filePath);
      const cached = own ?? movedFrom?.entry;
      const captureSessionDetails = provider === "claude" || provider === "codex";
      const savedRecords = (entry: CachedFile) =>
        entry.tailRecords.length === 0
          ? entry.records
          : dedupeWithinFile([...entry.records, ...entry.tailRecords]);
      const moved = own === undefined && movedFrom !== undefined ? { movedFrom } : {};
      // Provider is part of the identity: if both providers were ever pointed
      // at one directory, a hit parsed by the other parser must not be reused.
      if (
        cached &&
        cached.mtimeMs === mtimeMs &&
        cached.provider === provider &&
        (!captureSessionDetails || cached.details !== undefined)
      ) {
        // A rotation or copy can preserve both size and mtime. A rename
        // changes ctime too, so allow that when following the same file.
        if (
          cached.size === size &&
          (cached.fileId === undefined ||
            (cached.fileId === fileId && (own === undefined || cached.ctimeMs === ctimeMs)))
        ) {
          const settled = settleEntry(cached, format, yield* Clock.currentTimeMillis);
          return {
            records: savedRecords(cached),
            ...(own === undefined || cached.fileId === undefined || settled !== cached
              ? { update: { entry: { ...settled, fileId, ctimeMs }, replaces: own, ...moved } }
              : {}),
          };
        }
        // Compression keeps the mtime, and the frame declares the plain size:
        // together they show the archive holds exactly the bytes already read.
        if (
          own === undefined &&
          movedFrom !== undefined &&
          isCompressedTranscript(filePath) &&
          !isCompressedTranscript(movedFrom.path) &&
          (yield* Effect.promise(() => readZstdContentSize(filePath))) === cached.size
        ) {
          return {
            records: savedRecords(cached),
            update: { entry: { ...cached, size, fileId, ctimeMs }, replaces: own, ...moved },
          };
        }
      }

      // Only a strictly grown file may resume. Same size with a new mtime, or
      // a shrunken file, means rewritten content; re-parse it whole.
      const resumeFrom =
        cached !== undefined &&
        cached.provider === provider &&
        size > cached.size &&
        (cached.fileId === undefined || cached.fileId === fileId) &&
        (!captureSessionDetails || cached.details !== undefined)
          ? cached.position
          : undefined;

      const parsed = yield* Effect.promise(() => {
        const pending = pendingParses.get(filePath);
        if (
          pending?.provider === provider &&
          pending.base === cached &&
          pending.file.fileId === fileId &&
          pending.file.size === size &&
          pending.file.mtimeMs === mtimeMs &&
          pending.file.ctimeMs === ctimeMs
        )
          return pending.result;
        const result = readTranscriptRecords(filePath, format, resumeFrom, {
          captureSessionDetails,
        });
        const entry = { file, provider, base: cached, result };
        pendingParses.set(filePath, entry);
        started.push(entry);
        return result;
      });
      // A read failure is not an empty transcript: caching it under this
      // (size, mtime) would silently drop the file's usage until it changes.
      // A moved file's saved usage still counts from its old path meanwhile.
      if (parsed === null)
        return {
          records:
            own?.provider === provider
              ? dedupeWithinFile([...own.records, ...own.tailRecords])
              : [],
          failed: true,
        };

      // Stored already de-duplicated within the file, which is 99% of all
      // duplicates. The aggregator still runs the cross-file dedupe pass. This
      // pass combines the cached base and new lines, extending split timings.
      // The unfinished tail stays separate so it cannot mutate the saved base.
      // Cleanup can rewrite a Claude transcript in place, removing old exchanges.
      // Keep already-billed records with stable ids just as we do for deleted files.
      // Fresh rows win for ids still present (including an unfinished tail). Unkeyed
      // rows cannot be merged safely: an equal row may be a distinct billed event.
      const base =
        cached?.provider !== provider
          ? []
          : parsed.resumed
            ? cached.records
            : missingUsageRecords(cached.records, [...parsed.records, ...parsed.tailRecords]);
      const records = dedupeWithinFile([...base, ...parsed.records]);
      const tailRecords = dedupeWithinFile(parsed.tailRecords);
      const detailRows = new Map<string, (typeof parsed.details)[number]>();
      for (const detail of [
        ...(cached?.provider === provider ? (cached.details ?? []) : []),
        ...parsed.details,
      ]) {
        const key = encodeUsageRecordKey([
          detail.kind,
          detail.sessionId,
          detail.kind === "compaction" ? detail.timestampMs : detail.parentSessionId,
        ]);
        detailRows.set(key, detail);
      }
      const details = [...detailRows.values()];

      return {
        records:
          tailRecords.length === 0 ? records : dedupeWithinFile([...records, ...tailRecords]),
        update: {
          entry: settleEntry(
            {
              size,
              mtimeMs,
              fileId,
              ctimeMs,
              provider,
              records,
              tailRecords,
              details,
              tailDetails: parsed.tailDetails,
              position: parsed.position,
            },
            format,
            yield* Clock.currentTimeMillis,
          ),
          replaces: own,
          ...moved,
        },
      };
    });

  /** One provider directory's walk and parse, before rates are involved. */
  interface ScannedDir {
    readonly instanceIds?: readonly ProviderInstanceId[];
    readonly instanceId?: string;
    readonly displayName?: string;
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly action?: UsageSource["action"];
    /** Parsed records per file, or `null` when the directory does not exist. */
    readonly files:
      | readonly { readonly path: string; readonly records: readonly UsageRecord[] }[]
      | null;
    /** Answered from a cache while a refresh runs. */
    readonly refreshing?: true;
  }

  const scanTranscriptDirUncached = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    retentionCutoffMs: number,
    readSemaphore: Semaphore.Semaphore,
    started: PendingParse[],
  ) {
    const { provider, format, dir, volumeId, fileName, instanceId, displayName } = source;
    const identity = {
      instanceIds: source.instanceIds,
      ...(instanceId ? { instanceId } : {}),
      ...(displayName ? { displayName } : {}),
    };
    const exists = yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => null));
    if (exists === null) {
      // Saved replies still count, but we could not check for new ones.
      return {
        ...identity,
        provider,
        dir,
        volumeId,
        files: [],
        status: "partial",
        message: "Could not check this chat history. These numbers may be too low.",
      } satisfies ScannedDir;
    }
    if (!exists) return { ...identity, provider, dir, volumeId, files: null } satisfies ScannedDir;
    // Compressed transcripts are finished ones. Past the retention their
    // entries are pruned, so a window reaching further back (chat usage reads
    // from 0) would decompress every old archive again on each scan.
    const { files, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, {
        compressedSinceMs: retentionCutoffMs,
        ...(fileName === undefined ? {} : { fileName }),
        ...(provider === "kimi"
          ? { skipDirectory: (name, depth) => depth === 3 && KIMI_SKIP_DIR_NAMES.has(name) }
          : {}),
      }),
    );
    let identities: Map<string, string[]> | undefined;
    /**
     * The saved parse a file without its own entry continues: one of the same
     * identity whose path is gone. A copy still on disk is a live file of its
     * own, and the cross-file dedupe settles the overlap.
     */
    const findMovedFrom = Effect.fnUntraced(function* (filePath: string) {
      const identity = format.fileIdentity?.(filePath);
      if (identity === undefined || fileCache.has(filePath)) return undefined;
      identities ??= cachedPathsByIdentity(fileCache);
      let found: { readonly path: string; readonly entry: CachedFile } | undefined;
      for (const candidate of identities.get(provider + "\0" + identity) ?? []) {
        const entry = fileCache.get(candidate);
        if (candidate === filePath || entry?.provider !== provider) continue;
        if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => true))) continue;
        if (found === undefined || isLaterRead(entry, found.entry))
          found = { path: candidate, entry };
      }
      return found;
    });
    // A cold parse waits on disk reads, so a few files in flight read
    // close to twice as fast. Results keep walk order while sharing the read
    // permit pool across concurrent transcript directories.
    const read = yield* Effect.forEach(
      files,
      (file) =>
        findMovedFrom(file.path).pipe(
          Effect.flatMap((movedFrom) =>
            readSemaphore.withPermit(readFileRecords(file, provider, format, started, movedFrom)),
          ),
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ path, records, update }) => {
      if (update === undefined) return { path, records };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        !isLaterRead(current, update.entry)
      ) {
        fileCache.set(path, update.entry);
        cacheDirty = true;
      }
      // The saved usage moved with the file. Left at its old path it would
      // also count as a deleted transcript's history.
      const previous = update.movedFrom;
      if (previous !== undefined && fileCache.get(previous.path) === previous.entry) {
        fileCache.delete(previous.path);
        cacheDirty = true;
      }
      return { path, records };
    });
    // Unread files keep their cached usage, but the total may be short.
    const unread = failedPaths + read.filter((file) => file.failed).length;
    return {
      ...identity,
      provider,
      dir,
      volumeId,
      files: parsedFiles,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} saved ${unread === 1 ? "chat" : "chats"} could not be read, so these numbers may be too low.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  // Share one directory walk/parse across concurrent callers scanning the same window
  // (e.g. overlapping chat-usage scopes scanning from 0, or duplicate summary windows).
  const inFlightDirScans = new Map<string, Deferred.Deferred<ScannedDir>>();

  const scanTranscriptDir = (
    source: TranscriptSource,
    windowStartMs: number,
    retentionCutoffMs: number,
    readSemaphore: Semaphore.Semaphore,
  ): Effect.Effect<ScannedDir> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dirKey = `${source.provider}\0${source.dir}\0${source.fileName ?? ""}\0${windowStartMs}`;
        const existing = inFlightDirScans.get(dirKey);
        if (existing !== undefined) {
          const shared = yield* restore(Deferred.await(existing));
          return {
            ...shared,
            instanceIds: source.instanceIds,
            ...(source.instanceId ? { instanceId: source.instanceId } : {}),
            ...(source.displayName ? { displayName: source.displayName } : {}),
            volumeId: source.volumeId,
          } satisfies ScannedDir;
        }
        const created = Deferred.makeUnsafe<ScannedDir>();
        inFlightDirScans.set(dirKey, created);
        const started: PendingParse[] = [];
        yield* scanTranscriptDirUncached(
          source,
          windowStartMs,
          retentionCutoffMs,
          readSemaphore,
          started,
        ).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              for (const entry of started) {
                if (pendingParses.get(entry.file.path) === entry)
                  pendingParses.delete(entry.file.path);
              }
              if (inFlightDirScans.get(dirKey) === created) inFlightDirScans.delete(dirKey);
              return Deferred.done(created, exit);
            }),
          ),
          Effect.forkDetach,
        );
        return yield* restore(Deferred.await(created));
      }),
    );

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    filterInstanceIds?: ReadonlySet<ProviderInstanceId>,
  ) {
    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings)
          .pipe(
            Effect.flatMap((instances) => {
              if (
                filterInstanceIds !== undefined &&
                !instances.some((instance) => filterInstanceIds.has(instance.instanceId))
              ) {
                return Effect.succeed([] as const);
              }
              return reader.scan({
                instances,
                ...(filterInstanceIds === undefined ? {} : { filterInstanceIds }),
                settings,
                windowStartMs,
                retentionCutoffMs,
                awaitRefresh,
              });
            }),
          )
          .pipe(
            Effect.flatMap((sources) =>
              Effect.forEach(sources, ({ volumeId, ...source }) =>
                Effect.map(
                  volumeId === undefined
                    ? Effect.promise(() => readDirectoryVolumeId(source.dir))
                    : Effect.succeed(volumeId),
                  (resolved): ScannedDir => ({
                    ...source,
                    provider: reader.provider,
                    volumeId: resolved,
                  }),
                ),
              ),
            ),
            Effect.provideContext(readerContext),
          ),
      { concurrency: "unbounded" },
    );

    // Independent sources scan together. Transcript directories walk
    // concurrently while sharing one read semaphore so open transcript parses
    // stay at `TRANSCRIPT_READ_CONCURRENCY`. `Effect.forEach` preserves `dirs`
    // order, which aggregation relies on for first-seen deduplication.
    const readSemaphore = yield* Semaphore.make(TRANSCRIPT_READ_CONCURRENCY);
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        resolveTranscriptDirs(settings, retentionCutoffMs, filterInstanceIds).pipe(
          Effect.provideContext(readerContext),
          Effect.flatMap((dirs) =>
            Effect.forEach(
              dirs,
              (dir) => scanTranscriptDir(dir, windowStartMs, retentionCutoffMs, readSemaphore),
              { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
            ),
          ),
        ),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [...transcripts, ...scanDirs.flat()];
    return scanned;
  });

  const accountBindingsCache = new Map<
    string,
    {
      readonly at: number;
      readonly generation: number;
      readonly bindings: readonly UsageAccountBinding[];
    }
  >();

  const readAccountBindings = Effect.fnUntraced(function* (
    sources: readonly { readonly instanceIds?: readonly string[] | undefined }[],
  ) {
    // Read only metadata, through provider-thread/run joins. No chat
    // projections or message payloads are decoded to recover account ownership.
    const sharedInstanceIds = [
      ...new Set(
        sources.flatMap((source) =>
          (source.instanceIds?.length ?? 0) > 1 ? (source.instanceIds ?? []) : [],
        ),
      ),
    ];
    if (sharedInstanceIds.length === 0) return [];
    const cacheKey = [...sharedInstanceIds].sort().join("\0");
    const now = yield* Clock.currentTimeMillis;
    const cached = accountBindingsCache.get(cacheKey);
    if (
      cached !== undefined &&
      cached.generation === summaryGeneration &&
      isFresh(now, cached.at, USAGE_SUMMARY_FRESH_MS)
    ) {
      return cached.bindings;
    }
    const bindings = yield* sql<UsageAccountBinding>`
      -- An attempt usually has its original session. Only look up the provider
      -- thread when that id is missing.
      SELECT a.provider_instance_id AS instanceId,
        COALESCE(json_extract(a.payload_json, '$.nativeThreadId'), (
          SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId')
          FROM orchestration_v2_projection_provider_threads p
          WHERE p.provider_thread_id = a.provider_thread_id
        )) AS sessionId,
        json_extract(a.payload_json, '$.startedAt') AS startedAt
      FROM orchestration_v2_projection_run_attempts a
      WHERE a.provider_instance_id IN ${sql.in(sharedInstanceIds)}
      UNION ALL
      -- Check for an attempt using only the two indexes before opening either row.
      SELECT r.provider_instance_id,
        json_extract(p.payload_json, '$.nativeThreadRef.nativeId'),
        COALESCE(json_extract(r.payload_json, '$.startedAt'), r.requested_at)
      FROM orchestration_v2_projection_runs r
        INDEXED BY orchestration_v2_projection_runs_instance_idx
      CROSS JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id = r.provider_thread_id
      WHERE r.provider_instance_id IN ${sql.in(sharedInstanceIds)}
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a WHERE a.run_id = r.run_id)
    `.pipe(
      // Keep this worker reserved until the account scan finishes. Otherwise a
      // resumed turn can queue behind it even when another reader is idle.
      sql.withTransaction,
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read usage account ownership.",
            cause,
          }),
      ),
    );
    accountBindingsCache.set(cacheKey, {
      at: yield* Clock.currentTimeMillis,
      generation: summaryGeneration,
      bindings,
    });
    return bindings;
  });

  let lastCompletedFullScan:
    | {
        readonly settingsKey: string;
        readonly windowStartMs: number;
        readonly scannedDirs: readonly ScannedDir[];
        readonly accountBindings: readonly UsageAccountBinding[];
        readonly completedAt: number;
      }
    | undefined;

  const parseSummaryWindow = (input: UsageSummaryInput) =>
    Effect.gen(function* () {
      if (input.sinceDay > input.untilDay) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
        });
      }

      let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null =
        null;
      if (input.resolution === "hour") {
        const sinceTime =
          input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
        const untilTime =
          input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
        if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
          return yield* new UsageReadError({
            reason: "invalidWindow",
            detail: "Hourly usage requires valid sinceTime and untilTime instants",
          });
        }
        const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
        const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
        const durationMs = untilTimeMs - sinceTimeMs;
        if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
          return yield* new UsageReadError({
            reason: "invalidWindow",
            detail: "Hourly usage window must be greater than zero and at most 24 hours",
          });
        }
        hourlyWindow = { sinceTimeMs, untilTimeMs };
      }

      const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
      if (Option.isNone(windowStart)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: `sinceDay '${input.sinceDay}' is not a valid date`,
        });
      }
      const windowStartMs =
        (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;
      return { hourlyWindow, windowStartMs };
    });

  const aggregateScannedSummary = Effect.fnUntraced(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    scannedDirs: readonly ScannedDir[],
    accountBindings: readonly UsageAccountBinding[],
    startedAtMs: number,
    windowStartMs: number,
    retentionCutoffMs: number,
    hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null,
    options?: { readonly forceRefreshing?: boolean; readonly skipUnlistedRefresh?: boolean },
  ) {
    const hostId = NodeOS.hostname();
    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Cleanup may remove transcripts, but the usage we already saved still
    // contributes to its source through the normal aggregation and dedupe
    // path. Like the walk, skip files last written before the window: they
    // cannot hold records inside it.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    const filesByDir = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
      const livePaths = new Set(retainedFiles.map((file) => file.path));
      for (const [filePath, entry] of fileCache) {
        if (
          entry.provider !== provider ||
          entry.mtimeMs < retainedSinceMs ||
          livePaths.has(filePath) ||
          !isWithinDirectory(filePath, dir)
        )
          continue;
        retainedFiles.push({
          path: filePath,
          records:
            entry.tailRecords.length === 0
              ? entry.records
              : dedupeWithinFile([...entry.records, ...entry.tailRecords]),
        });
      }
      return retainedFiles;
    });
    if (!options?.skipUnlistedRefresh) {
      // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
      const rateModels = new Set<string>();
      for (const files of filesByDir) {
        for (const file of files) {
          for (const record of file.records) {
            const alias = modelAliases.get(record.model);
            const model = alias ?? record.model;
            if (priceOverrides.has(model.trim())) continue;
            rateModels.add(alias === undefined ? (record.rateModel ?? model) : model);
          }
        }
      }
      yield* refreshForUnlistedModels(rateModels);
    }

    // Read once, before aggregating: a rate refresh that lands mid-aggregation would otherwise
    // pair these totals with pricing metadata they were not computed from.
    const summaryPricing = pricing();
    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides,
      modelAliases,
    });

    const crossFileSessions = sharedSessions(filesByDir.flat());
    // Clients total sessions per directory, so a session split across two,
    // such as a rollout in both Codex homes at once, counts in the first.
    const sharedSessionDirs = new Map<string, number>();

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        files,
        status,
        message,
        action,
        refreshing,
        hostId: sourceHostId,
        instanceId,
        instanceIds,
        displayName,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      const accountSessions = new Map<string, Set<string>>();
      const attributed = (instanceIds?.length ?? 0) > 1;
      const accountFor = attributed
        ? createUsageAttribution(
            accountBindings,
            instanceIds ?? [],
            (filesByDir[index] ?? []).map((file) => ({
              ...file,
              details: [
                ...(fileCache.get(file.path)?.details ?? []),
                ...(fileCache.get(file.path)?.tailDetails ?? []),
              ],
            })),
          )
        : undefined;

      let processedSinceYield = 0;
      for (const file of filesByDir[index] ?? []) {
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const sidechain = accountFor ? claudeSidechain(file.path, file.records) : null;
        const eventOccurrences = new Map<string, number>();
        for (const record of file.records) {
          processedSinceYield += 1;
          if (processedSinceYield >= 2_000) {
            processedSinceYield = 0;
            yield* Effect.yieldNow;
          }
          let usageRecord = record;
          const shared = crossFileSessions.get(record.provider)?.has(record.sessionId)
            ? record.provider + "\0" + record.sessionId
            : undefined;
          if (shared !== undefined && record.dedupeKey === null) {
            // Match moved copies without collapsing repeated equal events
            // within one file (timestamps can have only second precision).
            // Only sessions seen in several files can have a copy to match.
            usageRecord = { ...record, dedupeKey: occurrenceKey(record, eventOccurrences) };
          }
          // Only sessions contributing in-window count; the mtime slack can
          // admit boundary files whose records fall outside the range.
          const account =
            accountFor?.(sidechain ? { ...sidechain, timestampMs: record.timestampMs } : record) ??
            instanceId;
          if (
            aggregator.add(usageRecord, dir, attributed ? account : undefined) &&
            record.sessionId.length > 0 &&
            (shared === undefined || (sharedSessionDirs.get(shared) ?? index) === index)
          ) {
            if (shared !== undefined) sharedSessionDirs.set(shared, index);
            sessionIds.add(record.sessionId);
            if (account !== undefined) {
              const sessions = accountSessions.get(account) ?? new Set<string>();
              sessions.add(record.sessionId);
              accountSessions.set(account, sessions);
            }
          }
        }
      }

      const sourceRefreshing = options?.forceRefreshing === true ? true : refreshing;
      sources.push({
        ...(instanceId ? { instanceId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(attributed
          ? {
              instances: (instanceIds ?? []).map((id) => ({
                instanceId: id,
                ...(settings.providerInstances[id]?.displayName
                  ? { displayName: settings.providerInstances[id].displayName }
                  : {}),
                distinctSessions: accountSessions.get(id)?.size ?? 0,
              })),
            }
          : {}),
        fingerprint: { hostId: sourceHostId ?? hostId, provider, resolvedHomePath: dir, volumeId },
        // Clients exclude missing sources, so saved records remain an available source.
        status: files === null && scannedFiles === 0 ? "missing" : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords: 0,
        distinctSessions: sessionIds.size,
        message: message ?? (files === null ? "No saved chats were found on this computer." : null),
        ...(action ? { action } : {}),
        ...(sourceRefreshing ? { refreshing: sourceRefreshing } : {}),
      });
    }

    const aggregated = aggregator.finish();
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
    } satisfies UsageSummary;
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
  ) {
    const { hourlyWindow, windowStartMs } = yield* parseSummaryWindow(input);
    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;

    const retentionCutoffMs = startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    // Pricing only matters once records are aggregated, so the rate table
    // loads while transcripts stream instead of gating them: a cold rates
    // fetch on a slow network no longer delays the scan by its own timeout.
    const [, scannedDirs] = yield* Effect.all(
      [
        ensureRates(false),
        collectDirs(windowStartMs, settings, retentionCutoffMs, input.awaitRefresh === true),
      ],
      { concurrency: 2 },
    );

    const accountBindings = yield* readAccountBindings(scannedDirs);
    const summary = yield* aggregateScannedSummary(
      input,
      settings,
      scannedDirs,
      accountBindings,
      startedAtMs,
      windowStartMs,
      retentionCutoffMs,
      hourlyWindow,
    );

    const pruned = pruneScanCache(fileCache, retentionCutoffMs);
    if (pruned > 0) cacheDirty = true;

    const settingsKey = usageSettingsKey(settings);
    const completedAt = yield* Clock.currentTimeMillis;
    if (
      !summary.sources.some((source) => source.refreshing === true) &&
      (lastCompletedFullScan === undefined ||
        lastCompletedFullScan.settingsKey !== settingsKey ||
        windowStartMs <= lastCompletedFullScan.windowStartMs ||
        !isFresh(completedAt, lastCompletedFullScan.completedAt, USAGE_SUMMARY_FRESH_MS))
    ) {
      lastCompletedFullScan = {
        settingsKey,
        windowStartMs,
        scannedDirs,
        accountBindings,
        completedAt,
      };
    }

    return summary;
  });

  /**
   * In-flight scans by window and settings, so concurrent identical requests (the usage
   * page open on two clients at once) share one scan instead of racing over
   * the same corpus twice. Readers read settings of their own, so a scan is
   * shared only under the same settings snapshot.
   */
  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (input: UsageSummaryInput, settings: ServerSettingsValue): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      // Past 24h advances its end every minute, but the hour buckets
      // remain aligned until the start moves. Keep the end on the reading.
      input.resolution === "hour" ? null : (input.untilTime ?? null),
      usageSettingsKey(settings),
    ]);

  const startSummaryScan = Effect.fnUntraced(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    summaryKey: string,
  ) {
    const generation = summaryGeneration;
    // A waiting read must never share a scan that answers with `refreshing`.
    const key = `${generation}:${input.awaitRefresh === true}:${summaryKey}:${input.untilTime ?? ""}`;
    const existing = inflightScans.get(key);
    if (existing !== undefined) return existing;

    // Enrollment and detached-fiber creation must be atomic. Otherwise a
    // canceled first caller can leave a Deferred with no scan to finish it.
    const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
    inflightScans.set(key, created);
    const scanId = ++nextSummaryScanId;
    yield* withCorpusUse(scanSummary(input, settings)).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (Exit.isSuccess(exit)) {
            const completedAt = yield* Clock.currentTimeMillis;
            const previous = completedSummaries.get(summaryKey);
            if (generation === summaryGeneration && (previous?.scanId ?? 0) < scanId) {
              completedSummaries.delete(summaryKey);
              const reading = { summary: exit.value, untilTime: input.untilTime };
              completedSummaries.set(summaryKey, { ...reading, completedAt, scanId });
              if (completedSummaries.size > USAGE_SUMMARY_CACHE_SIZE) {
                const oldest = completedSummaries.keys().next().value;
                if (oldest !== undefined) completedSummaries.delete(oldest);
              }
              if (completeReading(exit.value)) {
                summariesDirty = true;
                if (scanId > latestCompleteScanId) {
                  latestCompleteScanId = scanId;
                  yield* invalidateThreadRecordsCache;
                }
              }
            }
            // Register the cache write before the waiters resume.
            yield* schedulePersist;
          }
          inflightScans.delete(key);
          yield* Deferred.done(created, exit);
        }),
      ),
      Effect.forkDetach,
    );
    return created;
  }, Effect.uninterruptible);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    input: UsageSummaryInput,
    options?: { readonly preferCached?: boolean },
  ) {
    const settings = yield* readSettings;
    const key = scanKey(input, settings);
    if (options?.preferCached === true) {
      let cached = completedSummaries.get(key);
      if (cached === undefined && input.awaitRefresh !== true && summaryGeneration === 0) {
        const stored = yield* readStoredUsageSummary;
        if (Option.isSome(stored)) {
          const digest = yield* hashSummaryKey(key).pipe(
            Effect.option,
            Effect.map(Option.getOrUndefined),
          );
          const saved = [stored.value, stored.value.other].find(
            (reading) =>
              reading?.digest === digest &&
              reading?.summary.contractVersion === USAGE_CONTRACT_VERSION,
          );
          if (summaryGeneration === 0 && saved !== undefined) {
            cached = completedSummaries.get(key) ?? {
              summary: saved.summary,
              untilTime: saved.untilTime,
              completedAt: Number.NEGATIVE_INFINITY,
              scanId: 0,
            };
          }
        }
      }
      if (cached !== undefined && cached.untilTime !== input.untilTime) {
        // An earlier end is a useful preview only. Never count past the
        // requested end, satisfy a waiting reader, or bypass window validation.
        const { hourlyWindow } = yield* parseSummaryWindow(input);
        cached =
          input.awaitRefresh !== true &&
          hourlyWindow !== null &&
          cached.untilTime !== undefined &&
          Date.parse(cached.untilTime) < hourlyWindow.untilTimeMs
            ? { ...cached, completedAt: Number.NEGATIVE_INFINITY }
            : undefined;
      }
      if (cached !== undefined) {
        const now = yield* Clock.currentTimeMillis;
        if (
          isFresh(now, cached.completedAt, USAGE_SUMMARY_FRESH_MS) &&
          (input.awaitRefresh !== true ||
            !cached.summary.sources.some((source) => source.refreshing === true))
        ) {
          return cached.summary;
        }
        if (input.awaitRefresh !== true && cached.summary.sources.length > 0) {
          // The follow-up sent by the client waits on this same scan.
          yield* startSummaryScan({ ...input, awaitRefresh: true }, settings, key);
          return {
            ...cached.summary,
            sources: cached.summary.sources.map((source) => ({
              ...source,
              refreshing: true as const,
            })),
          };
        }
      }
      // Never block on a folder scan when the caller accepts a cached response:
      // answer immediately from the last completed scan or disk scan cache with
      // `refreshing: true` and share one background scan for follow-up `awaitRefresh`.
      if (cached === undefined && input.awaitRefresh !== true) {
        const { hourlyWindow, windowStartMs } = yield* parseSummaryWindow(input);
        const startedAtMs = yield* Clock.currentTimeMillis;
        const retentionCutoffMs = startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        const lastScan = lastCompletedFullScan;
        if (
          lastScan !== undefined &&
          lastScan.settingsKey === usageSettingsKey(settings) &&
          lastScan.windowStartMs <= windowStartMs
        ) {
          const summary = yield* aggregateScannedSummary(
            input,
            settings,
            lastScan.scannedDirs,
            lastScan.accountBindings,
            startedAtMs,
            windowStartMs,
            retentionCutoffMs,
            hourlyWindow,
            { forceRefreshing: true, skipUnlistedRefresh: true },
          );
          if (summary.sources.length > 0) {
            yield* startSummaryScan({ ...input, awaitRefresh: true }, settings, key);
            return summary;
          }
        }
        yield* ensureScanCacheLoaded;
        yield* ensureRatesFromDiskOnly;
        const dirs = yield* resolveTranscriptDirs(settings, retentionCutoffMs).pipe(
          Effect.provideContext(readerContext),
        );
        const cachedDirs: ScannedDir[] = dirs.map((source) => ({
          instanceIds: source.instanceIds,
          ...(source.instanceId ? { instanceId: source.instanceId } : {}),
          ...(source.displayName ? { displayName: source.displayName } : {}),
          provider: source.provider,
          dir: source.dir,
          volumeId: source.volumeId,
          files: [],
        }));
        if (cachedDirs.length > 0) {
          const accountBindings = yield* readAccountBindings(cachedDirs);
          const summary = yield* aggregateScannedSummary(
            input,
            settings,
            cachedDirs,
            accountBindings,
            startedAtMs,
            windowStartMs,
            retentionCutoffMs,
            hourlyWindow,
            { forceRefreshing: true, skipUnlistedRefresh: true },
          );
          if (summary.sources.length > 0) {
            yield* startSummaryScan({ ...input, awaitRefresh: true }, settings, key);
            return summary;
          }
        }
      }
    }
    const deferred = yield* startSummaryScan(input, settings, key);
    // Waiting stays interruptible. The detached scan continues for other
    // callers and still warms the cache if this caller leaves.
    return yield* Deferred.await(deferred);
  });

  // `awaitPersisted` is outside the service interface: tests use it to restart
  // against what a previous instance wrote.
  // All panels share one corpus refresh, including concurrent opens on several devices.
  // A refresh re-reads every changed transcript and rebuilds the whole corpus on the
  // server's own thread: about 4 s with one 1 GB chat transcript growing. So a result
  // stays current for `THREAD_RECORDS_FRESH_MS`, and an older one still answers at once
  // while its replacement is built.
  const buildThreadRecords = Effect.fnUntraced(function* (
    scanned: readonly ScannedDir[],
    settings: ServerSettingsValue,
    accountBindings?: readonly UsageAccountBinding[],
  ) {
    const resolvedBindings = accountBindings ?? (yield* readAccountBindings(scanned));
    const sources = scanned.map((source) => {
      const files = [...(source.files ?? [])];
      const live = new Set(files.map((file) => file.path));
      for (const [filePath, entry] of fileCache) {
        if (
          entry.provider === source.provider &&
          !live.has(filePath) &&
          isWithinDirectory(filePath, source.dir)
        )
          files.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : dedupeWithinFile([...entry.records, ...entry.tailRecords]),
          });
      }
      return {
        instanceId: source.instanceId,
        instanceIds: source.instanceIds,
        files: files.map((file) => {
          const cached = fileCache.get(file.path);
          const details =
            cached === undefined
              ? EMPTY_DETAILS
              : cached.tailDetails === undefined || cached.tailDetails.length === 0
                ? (cached.details ?? EMPTY_DETAILS)
                : [...(cached.details ?? EMPTY_DETAILS), ...cached.tailDetails];
          return {
            ...file,
            details,
          };
        }),
      };
    });
    const shared = sharedSessions(sources.flatMap((source) => source.files));
    const normalized = sources.map((source) => ({
      ...source,
      ...((source.instanceIds?.length ?? 0) > 1
        ? {
            accountFor: createUsageAttribution(
              resolvedBindings,
              source.instanceIds ?? [],
              source.files,
            ),
          }
        : {}),
      files:
        shared.size === 0
          ? source.files
          : source.files.map((file) => {
              let hasShared = false;
              for (const record of file.records) {
                if (
                  record.dedupeKey === null &&
                  shared.get(record.provider)?.has(record.sessionId)
                ) {
                  hasShared = true;
                  break;
                }
              }
              if (!hasShared) return file;
              const occurrences = new Map<string, number>();
              return {
                ...file,
                records: file.records.map((record) => {
                  if (
                    record.dedupeKey !== null ||
                    !shared.get(record.provider)?.has(record.sessionId)
                  )
                    return record;
                  return { ...record, dedupeKey: occurrenceKey(record, occurrences) };
                }),
              };
            }),
    }));
    return {
      sources: normalized,
      rates,
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
      modelAliases: resolveModelAliases(settings.usageModelAliases),
      partial: scanned.some(
        (source) =>
          source.status === "partial" || source.status === "failed" || source.refreshing === true,
      ),
    };
  });

  const loadThreadRecordsFor = (
    filterInstanceIds: ReadonlySet<ProviderInstanceId> | undefined,
    awaitRefresh: boolean,
    settings: ServerSettingsValue,
  ) =>
    withCorpusUse(
      Effect.gen(function* () {
        // Unscoped scans also discover the saved keep-warm directory.
        if (filterInstanceIds === undefined) yield* ensureScanCacheLoaded;
        const now = yield* Clock.currentTimeMillis;
        const [, scanned] = yield* Effect.all(
          [
            ensureRates(false),
            collectDirs(
              0,
              settings,
              now - CACHE_RETENTION_DAYS * 86_400_000,
              awaitRefresh,
              filterInstanceIds,
            ),
          ],
          { concurrency: 2 },
        );
        const built = yield* buildThreadRecords(scanned, settings);
        yield* schedulePersist;
        return built;
      }),
    );

  const loadThreadRecords = readSettings.pipe(
    Effect.flatMap((settings) => loadThreadRecordsFor(undefined, false, settings)),
  );
  type ThreadRecordsValue = Effect.Success<typeof loadThreadRecords>;
  let latestThreadRecords: { readonly at: number; readonly value: ThreadRecordsValue } | undefined;
  const SCOPED_THREAD_RECORDS_MAX = 32;
  const scopedThreadRecords = new Map<
    string,
    { readonly at: number; readonly value: ThreadRecordsValue }
  >();
  const inFlightScopedThreadRecords = new Map<
    string,
    Deferred.Deferred<ThreadRecordsValue, UsageReadError>
  >();
  const rememberScopedThreadRecords = (key: string, at: number, value: ThreadRecordsValue) => {
    scopedThreadRecords.delete(key);
    scopedThreadRecords.set(key, { at, value });
    while (scopedThreadRecords.size > SCOPED_THREAD_RECORDS_MAX) {
      const oldest = scopedThreadRecords.keys().next().value;
      if (oldest === undefined) break;
      scopedThreadRecords.delete(oldest);
    }
  };
  const threadRecords = yield* Cache.make({
    capacity: 1,
    timeToLive: Duration.millis(THREAD_RECORDS_FRESH_MS),
    lookup: (_key: string) => {
      const generation = threadCacheGeneration;
      return loadThreadRecords.pipe(
        Effect.tap((value) =>
          Effect.map(Clock.currentTimeMillis, (at) => {
            if (generation === threadCacheGeneration) latestThreadRecords = { at, value };
          }),
        ),
      );
    },
  });
  invalidateThreadRecordsCache = Effect.suspend(() => {
    threadUsageVersion++;
    threadCacheGeneration++;
    latestThreadRecords = undefined;
    scopedThreadRecords.clear();
    inFlightScopedThreadRecords.clear();
    return Cache.invalidateAll(threadRecords);
  });
  releaseCorpusMemory = Effect.gen(function* () {
    const startedGeneration = corpusGeneration;
    if (pendingPersists.size > 0) yield* awaitPersisted;
    if (cacheDirty && activeCorpusUsers === 0 && corpusGeneration === startedGeneration) {
      yield* persistCaches(true);
    }
    yield* scanCacheLoadLock.withPermit(
      Effect.gen(function* () {
        if (activeCorpusUsers > 0 || corpusGeneration !== startedGeneration) return;
        latestThreadRecords = undefined;
        scopedThreadRecords.clear();
        lastCompletedFullScan = undefined;
        yield* Cache.invalidateAll(threadRecords);
        // Only drop the raw scan cache if every parsed entry is safely on disk.
        if (!cacheDirty && pendingPersists.size === 0) {
          fileCache.clear();
          sourceCache.clear();
          scanCacheLoaded = false;
        }
      }),
    );
  });
  const refreshThreadRecords = Cache.get(threadRecords, "all");
  const pendingThreadRecordRefreshes = new Set<Fiber.Fiber<void>>();
  const readThreadRecords = Effect.gen(function* () {
    yield* readThreadSettings;
    const latest = latestThreadRecords;
    if (latest === undefined) return yield* refreshThreadRecords;
    const age = (yield* Clock.currentTimeMillis) - latest.at;
    if (age >= 0 && age < THREAD_RECORDS_FRESH_MS) {
      corpusGeneration += 1;
      if (activeCorpusUsers === 0) yield* scheduleIdleRelease;
      return latest.value;
    }
    // Too old to show: drop the stale corpus before allocating its replacement.
    if (age < 0 || age >= THREAD_RECORDS_MAX_STALE_MS) {
      latestThreadRecords = undefined;
      yield* Cache.invalidateAll(threadRecords);
      return yield* refreshThreadRecords;
    }
    // Detached, like the scans above: a caller that leaves must not cancel the
    // refresh the next caller is counting on. The cache keeps it to one at a time.
    const fiber = yield* refreshThreadRecords.pipe(Effect.ignore, Effect.forkDetach);
    pendingThreadRecordRefreshes.add(fiber);
    fiber.addObserver(() => pendingThreadRecordRefreshes.delete(fiber));
    return latest.value;
  });

  const sameMap = <K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>) => {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    for (const [key, value] of left) {
      if (!right.has(key) || right.get(key) !== value) return false;
    }
    return true;
  };
  const sameThreadRecords = (previous: ThreadRecordsValue, next: ThreadRecordsValue) => {
    if (
      previous.partial !== next.partial ||
      previous.rates !== next.rates ||
      !sameMap(previous.priceOverrides, next.priceOverrides) ||
      !sameMap(previous.modelAliases, next.modelAliases) ||
      previous.sources.length !== next.sources.length
    ) {
      return false;
    }
    for (let i = 0; i < previous.sources.length; i += 1) {
      const a = previous.sources[i]!;
      const b = next.sources[i]!;
      if (
        a.instanceId !== b.instanceId ||
        a.accountFor !== undefined ||
        b.accountFor !== undefined ||
        (a.instanceIds?.length ?? 0) !== (b.instanceIds?.length ?? 0) ||
        a.files.length !== b.files.length
      ) {
        return false;
      }
      if (a.instanceIds !== undefined && b.instanceIds !== undefined) {
        for (let j = 0; j < a.instanceIds.length; j += 1) {
          if (a.instanceIds[j] !== b.instanceIds[j]) return false;
        }
      }
      for (let j = 0; j < a.files.length; j += 1) {
        const fa = a.files[j]!;
        const fb = b.files[j]!;
        if (fa.path !== fb.path || fa.records !== fb.records || fa.details !== fb.details) {
          return false;
        }
      }
    }
    return true;
  };
  const startScopedThreadRecordsRefresh = Effect.fnUntraced(function* (
    scopeKey: string,
    instanceIds: ReadonlySet<ProviderInstanceId>,
    settings: ServerSettingsValue,
  ) {
    const existing = inFlightScopedThreadRecords.get(scopeKey);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<ThreadRecordsValue, UsageReadError>();
    inFlightScopedThreadRecords.set(scopeKey, created);
    const fiber = yield* loadThreadRecordsFor(instanceIds, true, settings).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          // An older scan can still finish for its callers after invalidation.
          // Never let it publish over a new scan or remove that scan's waiters.
          const at = yield* Clock.currentTimeMillis;
          if (inFlightScopedThreadRecords.get(scopeKey) !== created) {
            yield* Deferred.done(created, exit);
            return;
          }
          let resolved = exit;
          if (Exit.isSuccess(exit)) {
            const previous = scopedThreadRecords.get(scopeKey)?.value;
            if (previous !== undefined && sameThreadRecords(previous, exit.value)) {
              rememberScopedThreadRecords(scopeKey, at, previous);
              resolved = Exit.succeed(previous);
            } else {
              rememberScopedThreadRecords(scopeKey, at, exit.value);
              threadUsageVersion += 1;
            }
          }
          inFlightScopedThreadRecords.delete(scopeKey);
          yield* Deferred.done(created, resolved);
        }),
      ),
      Effect.ignore,
      Effect.forkDetach,
    );
    pendingThreadRecordRefreshes.add(fiber);
    fiber.addObserver(() => pendingThreadRecordRefreshes.delete(fiber));
    return created;
  }, Effect.uninterruptible);

  const readThreadRecordsFor: NonNullable<UsageService["Service"]["readThreadRecordsFor"]> = (
    options,
  ) =>
    Effect.gen(function* () {
      const settings = yield* readThreadSettings;
      const scopeKey = encodeUnknownJsonSync([
        threadCacheGeneration,
        [...options.instanceIds].sort(),
      ]);
      const now = yield* Clock.currentTimeMillis;
      const cacheVersion = threadUsageVersion;
      const latestFull = latestThreadRecords;
      if (latestFull !== undefined && isFresh(now, latestFull.at, THREAD_RECORDS_FRESH_MS)) {
        corpusGeneration += 1;
        if (activeCorpusUsers === 0) yield* scheduleIdleRelease;
        return { ...latestFull.value, cacheVersion };
      }
      const cachedScope = scopedThreadRecords.get(scopeKey);
      if (cachedScope !== undefined && isFresh(now, cachedScope.at, THREAD_RECORDS_FRESH_MS)) {
        corpusGeneration += 1;
        if (activeCorpusUsers === 0) yield* scheduleIdleRelease;
        return { ...cachedScope.value, cacheVersion };
      }

      if (options.preferCached === true && options.awaitRefresh !== true) {
        const stale =
          cachedScope !== undefined && isFresh(now, cachedScope.at, THREAD_RECORDS_MAX_STALE_MS)
            ? cachedScope.value
            : latestFull !== undefined && isFresh(now, latestFull.at, THREAD_RECORDS_MAX_STALE_MS)
              ? latestFull.value
              : undefined;
        if (stale !== undefined) {
          yield* startScopedThreadRecordsRefresh(scopeKey, options.instanceIds, settings);
          return { ...stale, refreshing: true as const };
        }
        // Reuse the last completed dashboard scan or disk scan cache immediately
        // so opening a chat's Usage line never blocks on a full rescan.
        const lastScan = lastCompletedFullScan;
        if (lastScan !== undefined && lastScan.settingsKey === usageSettingsKey(settings)) {
          const matching = lastScan.scannedDirs.filter((source) =>
            source.instanceIds !== undefined
              ? source.instanceIds.some((id) => options.instanceIds.has(id))
              : source.instanceId !== undefined &&
                options.instanceIds.has(ProviderInstanceId.make(source.instanceId)),
          );
          if (matching.length > 0) {
            const built = yield* buildThreadRecords(matching, settings, lastScan.accountBindings);
            yield* startScopedThreadRecordsRefresh(scopeKey, options.instanceIds, settings);
            return { ...built, refreshing: true as const };
          }
        }
        yield* ensureRatesFromDiskOnly;
        const dirs = yield* resolveTranscriptDirs(
          settings,
          now - CACHE_RETENTION_DAYS * 86_400_000,
          options.instanceIds,
        ).pipe(Effect.provideContext(readerContext));
        const cachedDirs: ScannedDir[] = dirs.map((source) => ({
          instanceIds: source.instanceIds,
          ...(source.instanceId ? { instanceId: source.instanceId } : {}),
          ...(source.displayName ? { displayName: source.displayName } : {}),
          provider: source.provider,
          dir: source.dir,
          volumeId: source.volumeId,
          files: [],
        }));
        // Agents that keep their usage in a database have nothing saved here yet: waiting beats a zero.
        if (cachedDirs.length > 0) {
          const built = yield* buildThreadRecords(cachedDirs, settings);
          yield* startScopedThreadRecordsRefresh(scopeKey, options.instanceIds, settings);
          return { ...built, refreshing: true as const };
        }
      }

      const deferred = yield* startScopedThreadRecordsRefresh(
        scopeKey,
        options.instanceIds,
        settings,
      );
      const value = yield* Deferred.await(deferred);
      return {
        ...value,
        cacheVersion: scopedThreadRecords.get(scopeKey)?.value === value ? threadUsageVersion : -1,
      };
    });
  /** Waits for the background refreshes started so far. Tests only, like `awaitPersisted`. */
  const awaitThreadRecordsRefreshed = Effect.suspend(() =>
    Fiber.awaitAll([...pendingThreadRecordRefreshes]),
  ).pipe(Effect.asVoid);
  // Attribute each turn to the account used for that attempt. Reading plan
  // activity must never trigger a transcript scan, login or pricing refresh.
  const CONTRIBUTOR_DAY_MS = 86_400_000;
  /** Every account's turns since `from`, however many accounts and models ask. */
  const readContributorTurns = (from: number, now: number) => {
    const since = DateTime.formatIso(DateTime.makeUnsafe(from));
    const readAt = DateTime.formatIso(DateTime.makeUnsafe(now));
    const touched = DateTime.formatIso(DateTime.makeUnsafe(from - CONTRIBUTOR_DAY_MS));
    return sql<ContributorTurn & { readonly instanceId: string | null }>`
      SELECT t.thread_id AS threadId, substr(c.title, 1, 120) AS title,
        json_extract(c.payload_json, '$.lineage.relationshipToParent') IS 'subagent' AS subagent,
        p.driver, t.started_at AS start, t.completed_at AS end,
        coalesce(json_extract(t.payload_json, '$.nativeThreadRef.nativeId'),
          json_extract(a.payload_json, '$.nativeThreadId'),
          json_extract(p.payload_json, '$.nativeThreadRef.nativeId')) AS sessionId,
        json_extract(t.payload_json, '$.turnTokenUsage.usageStatus') IS 'complete' AS complete,
        json_extract(t.payload_json, '$.turnTokenUsage.hasSubagents') AS subagents,
        CASE WHEN json_extract(t.payload_json, '$.turnTokenUsage.hasSubagents') THEN (
          SELECT n.started_at FROM orchestration_v2_projection_provider_turns n
          WHERE n.provider_thread_id = t.provider_thread_id AND n.ordinal > t.ordinal
          ORDER BY n.ordinal LIMIT 1
        ) END AS nextStart,
        coalesce(json_extract(t.payload_json, '$.turnTokenUsage.inputTokens'), 0)
          + coalesce(json_extract(t.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS tokens,
        coalesce(json_extract(t.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cached,
        coalesce(json_extract(t.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS output,
        coalesce(json_extract(t.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS cacheWrite,
        json_extract(r.payload_json, '$.modelSelection.model') AS model,
        json_extract(r.payload_json, '$.modelSelection') AS selection,
        root.thread_id AS rootId,
        CASE json_extract(root.payload_json, '$.lineage.relationshipToParent')
          WHEN 'subagent' THEN json_extract(root.payload_json, '$.lineage.parentThreadId')
        END AS awayParentId,
        substr(root.title, 1, 120) AS rootTitle,
        c.deleted_at IS NOT NULL AS deleted,
        coalesce(a.provider_instance_id, p.provider_instance_id) AS instanceId
      FROM orchestration_v2_projection_provider_turns t
      JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id = t.provider_thread_id
      JOIN orchestration_v2_projection_threads c ON c.thread_id = t.thread_id
      LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
      -- A fork is a chat of its own, though its lineage names the chat it came from.
      LEFT JOIN orchestration_v2_projection_threads root
        ON root.thread_id = CASE json_extract(c.payload_json, '$.lineage.relationshipToParent')
          WHEN 'fork' THEN c.thread_id
          ELSE json_extract(c.payload_json, '$.lineage.rootThreadId')
        END
      -- A provider thread is written after each of its turns, so an older one holds none of these.
      -- The day covers a clock that was set back in between.
      WHERE (p.updated_at >= ${touched} OR p.status = 'active')
        AND (t.completed_at BETWEEN ${since} AND ${readAt}
          OR (t.completed_at IS NULL AND t.status = 'running' AND t.started_at <= ${readAt}))
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read plan activity.",
            cause,
          }),
      ),
    );
  };
  // Usage asks once per account and plan period, all at the same moment, and again when the page
  // is reopened. Each read walks weeks of turns, so one of them answers every question.
  const CONTRIBUTOR_TURNS_SHARED_MS = 5_000;
  let sharedTurns:
    | {
        readonly from: number;
        readonly at: number;
        readonly fiber: Fiber.Fiber<
          ReadonlyArray<ContributorTurn & { readonly instanceId: string | null }>,
          UsageReadError
        >;
      }
    | undefined;
  const contributorTurns = Effect.fnUntraced(function* (from: number, now: number) {
    const current = sharedTurns;
    if (current && current.from <= from && from <= current.at && current.at <= now) return current;
    const start = Math.min(from, now - 7 * CONTRIBUTOR_DAY_MS);
    // Not the asking request's own work: the others still wait for it when that one is cancelled.
    const fiber = yield* readContributorTurns(start, now).pipe(Effect.forkIn(serviceScope));
    const shared = (sharedTurns = { from: start, at: now, fiber });
    yield* Fiber.await(fiber).pipe(
      Effect.flatMap((exit) =>
        exit._tag === "Success" ? Effect.sleep(CONTRIBUTOR_TURNS_SHARED_MS) : Effect.void,
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (sharedTurns === shared) sharedTurns = undefined;
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    return shared;
  });

  const readContributors = Effect.fn("UsageService.readContributors")(function* (
    input: UsageContributorsInput,
  ) {
    const asked = yield* Clock.currentTimeMillis;
    const from = input.since === null ? asked - 7 * CONTRIBUTOR_DAY_MS : Date.parse(input.since);
    if (!Number.isFinite(from) || from > asked || from < asked - 32 * CONTRIBUTOR_DAY_MS) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: "Choose a current plan period.",
      });
    }
    const shared = yield* contributorTurns(from, asked);
    // The moment the turns were read, so a running one is measured up to there.
    const now = shared.at;
    const since = DateTime.formatIso(DateTime.makeUnsafe(from));
    const readAt = DateTime.formatIso(DateTime.makeUnsafe(now));
    const instances = new Set<string>(input.instanceIds);
    const models = input.modelIds === undefined ? undefined : new Set<string>(input.modelIds);
    const found = (yield* Fiber.join(shared.fiber)).filter(
      (turn) =>
        turn.instanceId !== null &&
        instances.has(turn.instanceId) &&
        (turn.end === null || turn.end >= since) &&
        (models === undefined ||
          (turn.model != null && models.has(turn.model)) ||
          // A Claude chat on another model can still send subagents on these.
          (turn.driver === "claudeAgent" && (turn.end === null || Boolean(turn.subagents)))),
    );
    const { modelIds } = input;
    const rows =
      modelIds === undefined
        ? found
        : found.map((turn) =>
            turn.model && modelIds.includes(turn.model) ? turn : withoutOwnCount(turn),
          );
    yield* ensureRatesFromDiskOnly;
    const settings = yield* settingsService.getSettings.pipe(Effect.option);
    const aliases = resolveModelAliases(
      Option.isSome(settings) ? settings.value.usageModelAliases : {},
    );
    const priceOverrides = Option.isSome(settings)
      ? createOverrideRateTable(settings.value.usagePriceOverrides)
      : undefined;
    const listPrice = (record: PricedRecord) => {
      const priced = priceUsage(rates, record, priceOverrides);
      return priced.costSource === "unpriced" ? undefined : priced.costUsd;
    };
    const activity = contributorSamples(rows, from, now, transcriptProviders, {
      price: (record) => listPrice(aliasRecord(record, aliases)),
      modelIds: input.modelIds,
    });
    const oldestUseful = activity.oldestUseful;
    if (oldestUseful !== undefined) {
      yield* withCorpusUse(
        Effect.gen(function* () {
          yield* ensureScanCacheLoaded;
          const seen = new Set<string>();
          for (const file of fileCache.values()) {
            if (file.mtimeMs < oldestUseful) continue;
            const occurrences = new Map<string, number>();
            const unique = (record: UsageRecord) => {
              const key =
                record.dedupeKey === null
                  ? occurrenceKey(record, occurrences)
                  : encodeUsageRecordKey([record.provider, record.dedupeKey]);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            };
            activity.collect(file.provider, file.records, unique);
            activity.collect(file.provider, file.tailRecords, unique);
          }
        }),
      );
    }
    // A week holds thousands of turns and a handful of selections.
    const speeds = new Map<string, UsageSpeed>();
    const speedOf = ({ selection }: ContributorTurn): UsageSpeed => {
      if (!selection) return "standard";
      const speed = speeds.get(selection) ?? requestedSpeed(selection);
      speeds.set(selection, speed);
      return speed;
    };
    return aggregateContributors(rows, activity, since, readAt, (turn, mix) => {
      if (!turn.model) return undefined;
      const model = aliases.get(turn.model) ?? turn.model;
      return listPrice({
        model,
        rateModel: turn.driver === "antigravity" ? antigravityRateModel(model) : model,
        totals: {
          ...EMPTY_TOTALS,
          uncachedInputTokens: Math.max(
            0,
            mix.tokens - mix.cachedTokens - mix.outputTokens - mix.cacheWriteTokens,
          ),
          cachedInputTokens: mix.cachedTokens,
          cacheCreationTokens: mix.cacheWriteTokens,
          outputTokens: mix.outputTokens,
        },
        hourCacheCreationTokens: mix.hourCacheWriteTokens,
        speed: speedOf(turn),
        reportedCostUsd: null,
      });
    });
  });

  /** In-memory corpus residency counts for memory-release tests. */
  const inMemoryCorpusStats = Effect.sync(() => ({
    cachedFiles: fileCache.size,
    hasLatestThreadRecords: latestThreadRecords !== undefined,
  }));
  return {
    readSummary,
    readContributors,
    readThreadRecords,
    readThreadRecordsFor,
    refreshRates,
    threadUsageCacheVersion: readThreadSettings.pipe(Effect.map(() => threadUsageVersion)),
    awaitPersisted,
    awaitThreadRecordsRefreshed,
    inMemoryCorpusStats,
  } as const;
});

export const layer = Layer.effect(UsageService, make);
