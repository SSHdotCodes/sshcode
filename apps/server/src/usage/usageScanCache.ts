/**
 * Durable per-file scan cache.
 *
 * Transcripts are append-only and a file that has not changed can never yield
 * different usage, so parsed records are reused by file identity, size, mtime and ctime.
 * Without this every server restart re-parses the whole window: roughly 3.5s
 * for a 30-day scan here, against ~11ms to reload this cache.
 *
 * Caching *per file* rather than per day is deliberate. It is timezone
 * independent, so changing the reporting zone does not invalidate anything, and
 * it keeps cross-file de-duplication exact: cached entries are de-duplicated
 * within their own file only, and the aggregator still applies the global
 * dedupe pass over the small surviving key set.
 *
 * @module usageScanCache
 */
import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";
import { UsageSessionDetail } from "./usageSessionDetails.ts";

// v2: Codex fork-copy suppression changed what a file parses to, so v1
// entries would keep serving double-counted records forever.
// v3: entries carry the parse position and reducer state so a grown file
// re-parses only its appended bytes instead of starting over.
// v4: records carry Claude fast mode, which v3 rows never captured.
// v5: Codex records carry their service tier. v4 rows store speed the same
// way, so v4 entries still load; see `decodeScanCache` for v4 stateful entries.
// v6: response timing and request/link reducer state; older live files re-read once.
// v7: Grok keys include turn time. Re-read old Grok files to recover resumed turns.
// v8: Claude records carry hour-long cache writes, which cost more. Re-read Claude files once.
// v9: Codex uses the running total to distinguish equal replies from replays.
const USAGE_SCAN_CACHE_VERSION = 9 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * Each cache version writes its own file in the state directory. An older
 * server sharing that directory cannot read a newer cache and would replace
 * it, dropping saved usage for deleted transcripts. Separate files keep both.
 * A v9 server reads older history once, when its own file is missing.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v9.json";
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

/** Serialised as the index into this list. */
const isSessionDetails = Schema.is(Schema.Array(UsageSessionDetail));

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly details?: readonly UsageSessionDetail[];
  readonly tailDetails?: readonly UsageSessionDetail[];
  readonly size: number;
  readonly mtimeMs: number;
  /** Older caches predate the replacement check. */
  readonly fileId?: string;
  readonly ctimeMs?: number;
  readonly provider: UsageProviderKind;
  /** Records from newline-terminated lines, up to `position.resumeOffset`. */
  readonly records: readonly UsageRecord[];
  /**
   * Records from a trailing segment the writer had not newline-terminated at
   * parse time. Kept apart from `records` because an incremental parse
   * re-reads that segment and would otherwise double count it.
   */
  readonly tailRecords: readonly UsageRecord[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

/** A transcript nobody wrote to for this long is taken for finished. */
export const SETTLED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The entry without what only an active transcript needs to be read on, or the same entry. The
 * parse positions of finished Claude transcripts took more memory than the usage read from them.
 */
export function settleEntry(
  entry: CachedFile,
  format: TranscriptUsageFormat<unknown> | undefined,
  now: number,
): CachedFile {
  const saved = entry.position.state;
  if (saved === null || now - entry.mtimeMs < SETTLED_AFTER_MS) return entry;
  const state = format?.state?.settled?.(saved) ?? saved;
  return state === saved ? entry : { ...entry, position: { ...entry.position, state } };
}

/** At the same modification time, prefer the larger read. */
export function isLaterRead(a: Pick<CachedFile, "mtimeMs" | "size">, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

export function missingUsageRecords(
  previous: readonly UsageRecord[],
  fresh: readonly UsageRecord[],
) {
  const keys = new Set(
    fresh.flatMap((record) => (record.dedupeKey === null ? [] : [record.dedupeKey])),
  );
  return previous.filter((record) => record.dedupeKey !== null && !keys.has(record.dedupeKey));
}

/** Keep the latest position plus older billed events that a rewrite removed. */
export function mergeCachedFile(current: CachedFile, saved: CachedFile): CachedFile {
  if (current.provider !== saved.provider) return current;
  const [newer, older] = isLaterRead(saved, current) ? [saved, current] : [current, saved];
  const missing = missingUsageRecords(older.records, [...newer.records, ...newer.tailRecords]);
  return missing.length === 0 ? newer : { ...newer, records: [...missing, ...newer.records] };
}

/**
 * Row layout for the serialised form. Positional and interned rather than
 * object-per-record: on a 30-day window that is the difference between a file
 * measured in tens of megabytes and one under six.
 */
type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  /** Optional trailing field keeps existing cache rows readable. */
  rateModelIndex?: number | null,
  responseStartMs?: number | null,
  responseEndMs?: number | null,
  hourCacheCreationTokens?: number,
];

interface SerializedFile {
  readonly d?: readonly UsageSessionDetail[];
  readonly td?: readonly UsageSessionDetail[];
  readonly s: number;
  readonly m: number;
  readonly i?: string;
  readonly c?: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  /** Tail records; see `CachedFile.tailRecords`. */
  readonly t: readonly SerializedRecord[];
  /** Parse position: resume offset, guard length, guard hash. */
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  /** The format's encoded reducer state at `o`; `null` for stateless formats. */
  readonly cs: unknown;
}

interface SerializedCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

/** Model and session strings, each stored once and referenced by index. */
interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    record.responseTiming?.startMs ?? null,
    record.responseTiming?.endMs ?? null,
    ...(record.hourCacheCreationTokens === undefined
      ? ([] as const)
      : ([record.hourCacheCreationTokens] as const)),
  ];
  return {
    ...(entry.details ? { d: entry.details, td: entry.tailDetails ?? [] } : {}),
    s: entry.size,
    m: entry.mtimeMs,
    ...(entry.fileId === undefined || entry.ctimeMs === undefined
      ? {}
      : { i: entry.fileId, c: entry.ctimeMs }),
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    t: entry.tailRecords.map(serializeRecord),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Serialises the cache, interning the repeated model and session strings. */
export function encodeScanCache(cache: ScanCache): SerializedCache {
  const tables = makeInternTables();
  const files: Record<string, SerializedFile> = {};
  for (const [path, entry] of cache) files[path] = serializeFile(entry, tables);
  return {
    version: USAGE_SCAN_CACHE_VERSION,
    models: tables.models,
    sessions: tables.sessions,
    files,
  };
}

// Newlines separate whole entries without changing the JSON document. JSON.stringify
// escapes newlines in strings, so even unusual paths cannot introduce a boundary.
const FILES_START = ',"files":{\n';
const FILES_END = "\n}}";
const FILE_SEPARATOR = ",\n";
const CACHE_BATCH_CHARS = 256 * 1024;

const toJsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const NOTHING = Buffer.alloc(0);
const SEPARATOR = Buffer.from(FILE_SEPARATOR);
const COLON = Buffer.from(":");

/** A saved document, and where each entry's JSON lies in it. */
export interface ScanCacheDocument {
  readonly bytes: Uint8Array;
  readonly ranges: WeakMap<CachedFile, readonly [start: number, end: number]>;
}

/**
 * Returns a function that serialises the cache, re-encoding only the entries that changed since
 * `previous`. Pass that only while the file still holds exactly those bytes.
 *
 * Writes the same document as `encodeScanCache`. Most entries never change
 * between scans, and encoding all of them made each persist cost close to a
 * second on a large cache. Entries are replaced, never mutated, when their file
 * changes, so an entry found in `previous` by identity is copied from there: the
 * file itself is the memo, which held as text was another 67 MB. The intern tables
 * only grow, so a copied entry's indexes stay valid; a pruned entry can leave an
 * unused string behind until the next process start.
 */
export function makeScanCacheWriter() {
  const tables = makeInternTables();
  return Effect.fnUntraced(function* (
    cache: ScanCache,
    extra: Readonly<Record<string, unknown>>,
    previous?: ScanCacheDocument,
  ) {
    const files: Array<readonly [entry: CachedFile, key: Uint8Array, json: Uint8Array]> = [];
    let size = 0;
    let encoded = 0;
    // A copy, because scans go on between the batches.
    for (const [path, entry] of Array.from(cache)) {
      const range = previous?.ranges.get(entry);
      const fragment =
        range === undefined
          ? toJsonBytes(serializeFile(entry, tables))
          : previous!.bytes.subarray(...range);
      const key = Buffer.concat([
        files.length === 0 ? NOTHING : SEPARATOR,
        toJsonBytes(path),
        COLON,
      ]);
      files.push([entry, key, fragment]);
      size += key.length + fragment.length;
      if (range !== undefined) continue;
      encoded += fragment.length;
      if (encoded < CACHE_BATCH_CHARS) continue;
      encoded = 0;
      yield* Effect.yieldNow;
    }
    // Encoded after the files, which may have added to the intern tables.
    const head = toJsonBytes({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      models: tables.models,
      sessions: tables.sessions,
    });
    const start = Buffer.concat([head.subarray(0, -1), Buffer.from(FILES_START)]);
    const end = Buffer.from(FILES_END);
    const bytes = Buffer.allocUnsafeSlow(start.length + size + end.length);
    const ranges: ScanCacheDocument["ranges"] = new WeakMap();
    let offset = start.copy(bytes);
    for (const [entry, key, json] of files) {
      bytes.set(key, offset);
      offset += key.length;
      bytes.set(json, offset);
      ranges.set(entry, [offset, offset + json.length]);
      offset += json.length;
    }
    end.copy(bytes, offset);
    return { bytes, ranges } satisfies ScanCacheDocument;
  });
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const readScanCache = Effect.fnUntraced(function* (
  raw: string,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  options?: { readonly mergingInto: ReadonlyMap<string, CachedFile> },
) {
  const boundary = raw.indexOf(FILES_START);
  if (boundary < 0 || !raw.endsWith(FILES_END)) {
    // Older writers emitted a single compact line.
    const header = yield* parseJson(raw);
    return { header, cache: decodeScanCache(header, formats, options) };
  }

  // A large JSON.parse followed by validating every reducer state can stall
  // chat streaming for a second. Yield between complete files, and only
  // publish the result once even the last batch has parsed successfully.
  const header = yield* parseJson(raw.slice(0, boundary) + "}");
  const now = yield* Clock.currentTimeMillis;
  const cache: ScanCache = new Map();
  const end = raw.length - FILES_END.length;
  let start = boundary + FILES_START.length;
  while (start < end) {
    const next = raw.indexOf(FILE_SEPARATOR, start + CACHE_BATCH_CHARS);
    const files = yield* parseJson("{" + raw.slice(start, next < 0 ? end : next) + "}");
    if (typeof header === "object" && header !== null) {
      for (const [path, entry] of decodeScanCache({ ...header, files }, formats, options))
        cache.set(path, settleEntry(entry, formats.get(entry.provider), now));
    }
    if (next < 0) break;
    start = next + FILE_SEPARATOR.length;
    yield* Effect.yieldNow;
  }
  return { header, cache };
});

/**
 * Rebuilds the cache from a parsed document.
 *
 * Anything malformed yields an empty cache rather than an error: a corrupt
 * cache should cost one cold scan, never a broken page. Entries of a provider
 * without a transcript format in `formats` are dropped.
 *
 * During a locked merge, omit entries that cannot add history to the newer
 * in-memory read. A cold load always validates and restores every entry.
 */
export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  options?: { readonly mergingInto: ReadonlyMap<string, CachedFile> },
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  // The intern tables must be all strings: a numeric entry would pass the
  // undefined guard below, land in a record's model, and crash the aggregate
  // at lookupRate. A corrupt table rejects the whole cache.
  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Any corrupt row disqualifies the whole entry. Keeping the survivors
  // under the original (size, mtime) would read as a valid warm hit and the
  // file would never be re-parsed, silently losing the dropped rows' usage.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    for (const row of rows) {
      if (!isRecordArray(row) || row.length < 11) return null;
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        dedupeKey,
        reportedCostUsd,
        speedIndex,
        rateModelIndex,
        responseStartMs,
        responseEndMs,
        hourCacheCreation,
      ] = row as SerializedRecord;
      const speed = typeof speedIndex === "number" ? SPEEDS[speedIndex] : undefined;

      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      const rateModel = typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        (rateModelIndex != null && rateModel === undefined) ||
        !Number.isFinite(uncached) ||
        !Number.isFinite(cached) ||
        !Number.isFinite(cacheCreation) ||
        !Number.isFinite(output) ||
        !Number.isFinite(reasoning) ||
        speed === undefined ||
        (responseStartMs != null && !Number.isFinite(responseStartMs)) ||
        (responseEndMs != null && !Number.isFinite(responseEndMs)) ||
        (responseStartMs == null) !== (responseEndMs == null) ||
        (hourCacheCreation !== undefined && !Number.isFinite(hourCacheCreation))
      ) {
        return null;
      }

      // A moved transcript can leave a billed copy in the old cache. Give
      // that copy the same key as the live turn so it is only charged once.
      let key = typeof dedupeKey === "string" ? dedupeKey : null;
      if (
        provider === "grok" &&
        version < 7 &&
        key !== null &&
        key.endsWith(`:${model}`) &&
        !key.endsWith(`:${timestampMs}:${model}`)
      ) {
        key = `${key.slice(0, -model.length)}${timestampMs}:${model}`;
      }
      records.push({
        provider,
        timestampMs,
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        ...(hourCacheCreation === undefined ? {} : { hourCacheCreationTokens: hourCacheCreation }),
        reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        speed,
        ...(responseStartMs == null || responseEndMs == null
          ? {}
          : {
              responseTiming: { startMs: responseStartMs, endMs: responseEndMs },
            }),
        dedupeKey: key,
      });
    }
    return records;
  };

  for (const [path, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") continue;
    if (entry.p === undefined) continue;
    const format = formats.get(entry.p);
    if (format === undefined) continue;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      typeof entry.o !== "number" ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      typeof entry.gl !== "number" ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      typeof entry.gh !== "number" ||
      !Number.isFinite(entry.gh)
    ) {
      continue;
    }
    // Keep deleted history. Only re-read live files affected by each format change.
    const legacy =
      version < 6 ||
      (entry.p === "grok" && version < 7) ||
      (entry.p === "claude" && version < 8) ||
      (entry.p === "codex" && version < 9);
    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) continue;

    const provider = entry.p;
    // missingUsageRecords carries over only keyed, complete records from the
    // older file. Matching keys in order prove the newer read has them all.
    // A rewrite or a record shifted into the tail falls through to the full merge.
    const held = options?.mergingInto.get(path);
    if (
      !legacy &&
      held?.provider === provider &&
      !isLaterRead({ mtimeMs: entry.m, size: entry.s }, held) &&
      entry.r.every((row, index) => {
        if (!isRecordArray(row)) return false;
        const key = row[8]; // SerializedRecord.dedupeKey
        return key === null || (typeof key === "string" && key === held.records[index]?.dedupeKey);
      })
    )
      continue;
    const records = decodeRecords(entry.r, provider);
    const tailRecords = decodeRecords(entry.t, provider);
    if (records === null || tailRecords === null) continue;

    const details = isSessionDetails(entry.d) ? entry.d : undefined;
    const tailDetails = isSessionDetails(entry.td) ? entry.td : undefined;
    cache.set(path, {
      ...(details ? { details, tailDetails: tailDetails ?? [] } : {}),
      size: legacy ? -1 : entry.s,
      mtimeMs: entry.m,
      ...(typeof entry.i === "string" && typeof entry.c === "number"
        ? { fileId: entry.i, ctimeMs: entry.c }
        : {}),
      provider,
      records,
      tailRecords,
      position: legacy
        ? { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null }
        : {
            resumeOffset: entry.o,
            guardLength: entry.gl,
            guardHash: entry.gh,
            state: entry.cs,
          },
    });
  }

  return cache;
}

/**
 * Per provider, whether a persisted state is valid: `null`, or one the
 * format's schema accepts.
 */
function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);
      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

/** Keeps saved usage after transcript cleanup, until the reporting retention expires. */
export function pruneScanCache(cache: ScanCache, retentionCutoffMs: number): number {
  let removed = 0;
  for (const [path, entry] of cache) {
    if (entry.mtimeMs < retentionCutoffMs) {
      cache.delete(path);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Keeps the first billing record while extending a split response through its
 * last line. Copies are replaced, so a resumed parse never mutates cached rows.
 */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const seen = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = seen.get(record.dedupeKey);
      if (index !== undefined) {
        const first = kept[index]!;
        if (first.responseTiming !== undefined)
          kept[index] = {
            ...first,
            responseTiming: {
              startMs: first.responseTiming.startMs,
              endMs: record.responseTiming?.endMs ?? record.timestampMs,
            },
          };
        continue;
      }
      seen.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
