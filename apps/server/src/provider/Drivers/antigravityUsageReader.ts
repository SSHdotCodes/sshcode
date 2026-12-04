// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime, which the cache fingerprint needs.
import * as NodeFSP from "node:fs/promises";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

/** Antigravity stores usage metadata as protobuf, independently of conversation text. */
function fields(bytes: Uint8Array): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
};

// Effort and routing variants share the base model's price.
function antigravityRateModel(model: string): string {
  const base = model.replace(
    /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
    "",
  );
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : base === "gemini-3-flash"
        ? "gemini-3-flash-preview"
        : base;
}

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) models.set(id, model);
  else if (
    previous !== null &&
    (model === null || antigravityRateModel(previous) !== antigravityRateModel(model))
  ) {
    models.set(id, null);
  }
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1);
  const model = step ? nested(data, 24) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice());
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice()));
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8)) ?? timestamp(nested(data, 1)))
      : timestamp(nested(nested(data, 9), 4)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

/** A conversation database whose usage tables are missing or undecodable. */
class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/**
 * Rows per statement. One statement.all() holds the event loop until every row
 * it returns is in memory, and a generation row carries the conversation's
 * whole context so far, often megabytes, so generations are read one at a time.
 */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 64;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  yield* sql.unsafe("PRAGMA busy_timeout = 100");
  return yield* Effect.gen(function* () {
    const tables = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).map((row) => row.name),
    );
    // Not a conversation store, e.g. agy's conversation_summaries.db index.
    if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
    // Runs `query` a page at a time, binding the last rowid read and the page
    // size. A rowid seek works whatever the table's indexes. Antigravity declares
    // idx as the INTEGER PRIMARY KEY, so rowid order is idx order; the sort keeps
    // idx order where rows are stored otherwise.
    const readMetadata = Effect.fnUntraced(function* (
      query: string,
      pageRows: number,
      step: boolean,
    ) {
      const entries: Array<{ idx: number; entry: Metadata }> = [];
      // Below every rowid.
      let after = -Infinity;
      while (true) {
        // Untraced: a cold read runs one of these per generation.
        const rows = yield* sql
          .unsafe<{
            readonly row_id: number;
            readonly idx: unknown;
            readonly data: unknown;
          }>(query, [after, pageRows])
          .pipe(Effect.withTracerEnabled(false));
        for (const row of rows) {
          // Skipped here rather than in SQL, so a statement never scans past
          // more than one page of steps that have no metadata.
          if (step && row.data === null) continue;
          const idx = row.idx;
          if (typeof idx !== "number") {
            return yield* new AntigravityDatabaseDecodeError({ path });
          }
          entries.push({ idx, entry: yield* decode(() => metadata(blob(row.data), step)) });
        }
        if (rows.length < pageRows) break;
        after = rows[rows.length - 1]!.row_id;
        yield* Effect.yieldNow;
      }
      return entries.sort((a, b) => a.idx - b.idx);
    });
    const generations = tables.has("gen_metadata")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
          GENERATION_PAGE_ROWS,
          false,
        )
      : [];
    let trajectoryTimestamp: number | null = null;
    if (tables.has("trajectory_metadata_blob")) {
      for (const row of yield* sql.unsafe<{ readonly data: unknown }>(
        "SELECT data FROM trajectory_metadata_blob",
      )) {
        trajectoryTimestamp ??= yield* decode(() => timestamp(nested(fields(blob(row.data)), 2)));
      }
    }
    const steps = tables.has("steps")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
          STEP_PAGE_ROWS,
          true,
        )
      : [];
    return yield* decode(() => {
      const models = new Map<number, string | null>();
      for (const { entry } of [...generations, ...steps]) {
        if (entry.modelId > 0 && isConcreteModel(entry.model))
          rememberModel(models, entry.modelId, entry.model);
      }
      return {
        candidates: usageCandidates(
          sessionId,
          generations,
          steps,
          trajectoryTimestamp,
          fallbackTimestamp,
        ),
        models,
      };
    });
  }).pipe(sql.withTransaction);
});

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: Effect.Success<ReturnType<typeof readDatabase>>;
}

interface MergedFileEntry {
  readonly root: string;
  readonly path: string;
  readonly maxTimestampMs: number;
  readonly records: readonly UsageRecord[];
}

interface MergedCacheEntry {
  readonly walkErrors: readonly string[];
  readonly items: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly canonical: string;
    readonly fingerprint: string;
  }>;
  readonly files: readonly MergedFileEntry[];
}

const nameCollator = new Intl.Collator();
const mergedUsageCache = new WeakMap<Map<string, CachedDatabase>, MergedCacheEntry>();

function filterMergedFiles(
  mergedFiles: readonly MergedFileEntry[],
  sinceMs: number,
): Array<{ root: string; path: string; records: UsageRecord[] }> {
  return mergedFiles.map((file) => {
    if (file.records.length === 0 || file.maxTimestampMs < sinceMs) {
      return { root: file.root, path: file.path, records: [] };
    }
    const records: UsageRecord[] = [];
    for (const record of file.records) {
      if (record.timestampMs >= sinceMs) records.push(record);
    }
    return { root: file.root, path: file.path, records };
  });
}

/**
 * Parsed databases keyed by canonical path. An entry is reused only while both
 * the database and its `-wal` sidecar keep the same size, mtime and ctime: new
 * rows land in the WAL without touching the main file until a checkpoint, and
 * ctime moves on any content write even when mtime is restored.
 */
export const makeAntigravityUsageCache = () => new Map<string, CachedDatabase>();

/**
 * Reads and merges aliases across every configured Antigravity store before date
 * filtering. With a cache, databases unchanged since the previous read are not
 * decoded again, and unchanged store sets reuse their merged result directly.
 */
export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: Map<string, CachedDatabase>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const errors: string[] = [];
  const visited = new Set<string>();
  const discovered: Array<{
    readonly root: string;
    readonly path: string;
    readonly canonical: string;
  }> = [];
  const readDbSemaphore = yield* Semaphore.make(4);
  const statPair = (path: string) =>
    Effect.tryPromise(async () => {
      const [stat, wal] = await Promise.all([
        NodeFSP.stat(path),
        NodeFSP.stat(`${path}-wal`).catch(() => null),
      ]);
      const part = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const walPart = wal === null ? "-" : `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
      return { mtimeMs: stat.mtimeMs, fingerprint: `${part}/${walPart}` };
    });
  const readUncachedFile = Effect.fn("readAntigravityUsage.readFile")(function* (
    path: string,
    canonical: string,
    fingerprint: string,
    mtimeMs: number,
  ) {
    const data = yield* readDbSemaphore.withPermit(
      readDatabase(path, pathService.basename(path, ".db"), mtimeMs).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path, readonly: true })),
      ),
    );
    cache?.set(canonical, { fingerprint, data });
    return data;
  });
  const walk = (directory: string, root: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entries = yield* Effect.tryPromise(() =>
        NodeFSP.readdir(directory, { withFileTypes: true }),
      ).pipe(
        Effect.catch((cause) => {
          const error = cause.cause;
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            errors.push(directory);
          }
          return Effect.succeed(null);
        }),
      );
      if (entries === null) return;
      const relevant = entries.filter(
        (entry) =>
          !entry.isSymbolicLink() &&
          (entry.isDirectory() ||
            (entry.isFile() && entry.name.endsWith(".db")) ||
            (!entry.isDirectory() && !entry.isFile())),
      );
      relevant.sort((a, b) => nameCollator.compare(a.name, b.name));
      // Resolve the directory once instead of running realpath() on every .db file.
      // Symlink entries are skipped below, so joining onto canonicalDir matches realpath(file).
      let canonicalDir: string | undefined;
      for (const entry of relevant) {
        const path = pathService.join(directory, entry.name);
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (!isDir && !isFile) {
          // Fallback for filesystems where dirent d_type is DT_UNKNOWN.
          const info = yield* Effect.tryPromise(() => NodeFSP.lstat(path)).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (info === null || info.isSymbolicLink()) continue;
          isDir = info.isDirectory();
          isFile = info.isFile();
        }
        if (isDir) {
          yield* walk(path, root);
        } else if (isFile && entry.name.endsWith(".db")) {
          if (canonicalDir === undefined) {
            canonicalDir = yield* fileSystem
              .realPath(directory)
              .pipe(Effect.orElseSucceed(() => directory));
          }
          const canonical = pathService.join(canonicalDir, entry.name);
          if (visited.has(canonical)) continue;
          visited.add(canonical);
          discovered.push({ root, path, canonical });
        }
      }
    });
  for (const root of roots) yield* walk(root, root);
  const walkErrors = errors.slice();
  // Fingerprint and read discovered databases concurrently while preserving
  // exact sorted discovery order for model learning and alias merging.
  const loaded = yield* Effect.forEach(
    discovered,
    ({ root, path, canonical }) =>
      Effect.gen(function* () {
        const { mtimeMs, fingerprint } = yield* statPair(path);
        const cached = cache?.get(canonical);
        if (cached?.fingerprint === fingerprint) {
          return {
            root,
            path,
            canonical,
            fingerprint: fingerprint as string | null,
            data: cached.data,
            fromCache: true,
            error: null as string | null,
          };
        }
        const data = yield* readUncachedFile(path, canonical, fingerprint, mtimeMs);
        return {
          root,
          path,
          canonical,
          fingerprint: fingerprint as string | null,
          data,
          fromCache: false,
          error: null as string | null,
        };
      }).pipe(
        Effect.catch(() =>
          Effect.succeed({
            root,
            path,
            canonical,
            fingerprint: null as string | null,
            data: null,
            fromCache: false,
            error: path as string | null,
          }),
        ),
      ),
    { concurrency: 64 },
  );
  if (cache !== undefined) {
    for (const key of cache.keys()) if (!visited.has(key)) cache.delete(key);
    const prevMerged = mergedUsageCache.get(cache);
    if (
      prevMerged !== undefined &&
      prevMerged.walkErrors.length === walkErrors.length &&
      prevMerged.walkErrors.every((entry, index) => entry === walkErrors[index]) &&
      prevMerged.items.length === loaded.length &&
      loaded.every((item, index) => {
        const previous = prevMerged.items[index]!;
        return (
          item.fromCache &&
          item.error === null &&
          item.fingerprint === previous.fingerprint &&
          item.canonical === previous.canonical &&
          item.root === previous.root &&
          item.path === previous.path
        );
      })
    ) {
      return { files: filterMergedFiles(prevMerged.files, sinceMs), errors };
    }
  }
  const mergedFiles: Array<{
    root: string;
    path: string;
    maxTimestampMs: number;
    records: UsageRecord[];
  }> = [];
  const models = new Map<number, string | null>();
  const pending: Array<{ data: NonNullable<CachedDatabase["data"]>; fileIndex: number }> = [];
  const identities = new Map<string, number>();
  const groups: Array<{
    record: UsageRecord;
    modelQuality: number;
    timestampQuality: number;
    parent: number;
    size: number;
    owner: number;
    fileIndex: number;
  }> = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (
    candidate: UsageCandidate,
    model: string,
    modelQuality: number,
    fileIndex: number,
  ) => {
    const index = groups.length;
    const record =
      model === candidate.record.model ? candidate.record : { ...candidate.record, model };
    groups.push({
      record,
      modelQuality,
      timestampQuality: candidate.timestampQuality,
      parent: index,
      size: 1,
      owner: index,
      fileIndex,
    });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };
  let hasFileError = false;
  for (const item of loaded) {
    if (item.error !== null) {
      hasFileError = true;
      errors.push(item.error);
      continue;
    }
    if (item.data === null) continue;
    for (const [id, model] of item.data.models) rememberModel(models, id, model);
    const fileIndex = mergedFiles.length;
    mergedFiles.push({
      root: item.root,
      path: item.path,
      maxTimestampMs: -Infinity,
      records: [],
    });
    pending.push({ data: item.data, fileIndex });
  }
  for (const { data, fileIndex } of pending) {
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      const modelQuality =
        candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality;
      append(candidate, model, modelQuality, fileIndex);
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }
  for (const [index, group] of groups.entries()) {
    if (group.parent === index) {
      const file = mergedFiles[group.fileIndex]!;
      const record = withRateModel(group.record);
      file.records.push(record);
      if (record.timestampMs > file.maxTimestampMs) file.maxTimestampMs = record.timestampMs;
    }
  }
  if (cache !== undefined) {
    if (!hasFileError) {
      mergedUsageCache.set(cache, {
        walkErrors,
        items: loaded.map((item) => ({
          root: item.root,
          path: item.path,
          canonical: item.canonical,
          fingerprint: item.fingerprint!,
        })),
        files: mergedFiles,
      });
    } else {
      mergedUsageCache.delete(cache);
    }
  }
  return { files: filterMergedFiles(mergedFiles, sinceMs), errors };
});
