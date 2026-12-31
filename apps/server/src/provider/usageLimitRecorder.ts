// @effect-diagnostics nodeBuiltinImport:off -- Synchronous hashing anonymizes identifiers before they enter the archive.
import * as NodeCrypto from "node:crypto";
import {
  IsoDateTime,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderAuth,
  type ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export const USAGE_LIMIT_RECORDING_MAX_BYTES = 4 * 1024 * 1024;
/**
 * A counter that has not moved is written again this often, so the archive still shows it was
 * being read. Writing every five-minute check would fill the cap in days, not the four weeks kept.
 */
export const USAGE_LIMIT_RECORDING_HEARTBEAT_MS = 30 * 60_000;
// A reset that moves less than this is the same period (rolling resets jitter by seconds).
const SAME_RESET_MS = 10 * 60_000;
const MAX_AGE_MS = 28 * 24 * 3_600_000;
// Match usageLimitHistory: a >5-point mid-period fall that does not bounce right back
// means either an early reset or a changed plan size, so comparing percentages would mislead.
const RESTART_DROP = 5;
const STALE_BOUNCE_MS = 15 * 60_000;

const WEEK = 7 * 24 * 3_600_000;

function sameBudget(
  left: ServerProviderUsageLimits["windows"][number]["includedBudget"],
  right: ServerProviderUsageLimits["windows"][number]["includedBudget"],
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return left.amount === right.amount && left.currency === right.currency;
}

// Separate series whenever the credential, workspace, auth kind, or plan tier changes.
function seriesId(
  instanceId: ProviderInstanceId,
  limits: ServerProviderUsageLimits,
  auth?: ServerProviderAuth,
) {
  const authenticated = auth?.status === "authenticated" ? auth : undefined;
  const qualifiers = authenticated
    ? [authenticated.workspaceId, authenticated.type, authenticated.label]
    : [];
  const identity = limits.credentialFingerprint
    ? qualifiers.some((value) => value !== undefined)
      ? JSON.stringify([limits.credentialFingerprint, ...qualifiers])
      : limits.credentialFingerprint
    : authenticated?.email
      ? JSON.stringify([authenticated.email.toLowerCase(), ...qualifiers])
      : "";
  return anonymous(instanceId, identity);
}

function anonymous(instanceId: ProviderInstanceId, identity: string) {
  return NodeCrypto.createHash("sha256")
    .update(`${instanceId}\0${identity}`)
    .digest("hex")
    .slice(0, 24);
}

interface LastReading {
  readonly at: number;
  readonly usedPercent: number;
  readonly resetsAt: number | null;
  readonly limited: boolean | undefined;
  readonly restartedAt: string | undefined;
  readonly includedBudget: ServerProviderUsageLimits["windows"][number]["includedBudget"];
}

const lastReadingOf = (row: RecordedUsageLimitReading): LastReading => ({
  at: Date.parse(row.checkedAt),
  usedPercent: row.usedPercent,
  resetsAt: row.resetsAt === undefined ? null : Date.parse(row.resetsAt),
  limited: row.limited,
  restartedAt: row.restartedAt,
  includedBudget: row.includedBudget,
});

function worthRecording(last: LastReading | undefined, next: LastReading): boolean {
  if (last === undefined) return true;
  if (next.at <= last.at) return false;
  if (next.at - last.at >= USAGE_LIMIT_RECORDING_HEARTBEAT_MS) return true;
  if (
    next.usedPercent !== last.usedPercent ||
    next.limited !== last.limited ||
    next.restartedAt !== last.restartedAt ||
    !sameBudget(next.includedBudget, last.includedBudget)
  )
    return true;
  if (next.resetsAt === null || last.resetsAt === null) return next.resetsAt !== last.resetsAt;
  return Math.abs(next.resetsAt - last.resetsAt) > SAME_RESET_MS;
}

/**
 * True when readings in the same reset period show an early restart or a mid-period drop
 * (such as a banked reset or plan size change) that did not immediately bounce back.
 */
function periodDisturbed(
  series: readonly RecordedUsageLimitReading[],
  resetAt: number,
  upTo: number,
  incoming?: {
    readonly at: number;
    readonly usedPercent: number;
    readonly restartedAt?: string | undefined;
  },
): boolean {
  let peak = Number.NEGATIVE_INFINITY;
  let pendingDrop: { readonly at: number; readonly before: number } | undefined;
  const visit = (at: number, usedPercent: number, restartedAt: string | undefined): boolean => {
    if (pendingDrop !== undefined) {
      if (
        at - pendingDrop.at <= STALE_BOUNCE_MS &&
        usedPercent >= pendingDrop.before - RESTART_DROP
      )
        pendingDrop = undefined;
      else if (at - pendingDrop.at > STALE_BOUNCE_MS) return true;
    }
    const dropped = peak - usedPercent > RESTART_DROP;
    if (dropped && pendingDrop === undefined) pendingDrop = { at, before: peak };
    else if (restartedAt !== undefined && pendingDrop === undefined) return true;
    if (usedPercent > peak) peak = usedPercent;
    return false;
  };
  for (const row of series) {
    const at = Date.parse(row.checkedAt);
    if (at > upTo) break;
    if (!row.resetsAt || Math.abs(Date.parse(row.resetsAt) - resetAt) > SAME_RESET_MS) continue;
    if (visit(at, row.usedPercent, row.restartedAt)) return true;
  }
  if (incoming && visit(incoming.at, incoming.usedPercent, incoming.restartedAt)) return true;
  return pendingDrop !== undefined;
}

/** Only quota measurements and opaque instance identities belong on disk, never auth or labels. */
const RecordedReading = Schema.Struct({
  instanceId: Schema.String,
  driver: ProviderDriverKind,
  windowId: Schema.String,
  kind: ServerProviderUsageWindow.fields.kind,
  usedPercent: ServerProviderUsageWindow.fields.usedPercent,
  resetsAt: Schema.optional(IsoDateTime),
  checkedAt: IsoDateTime,
  windowDurationMins: ServerProviderUsageWindow.fields.windowDurationMins,
  includedBudget: ServerProviderUsageWindow.fields.includedBudget,
  limited: ServerProviderUsageWindow.fields.limited,
  restartedAt: ServerProviderUsageWindow.fields.restartedAt,
  recentPercentPerHour: ServerProviderUsageWindow.fields.recentPercentPerHour,
});
export type RecordedUsageLimitReading = typeof RecordedReading.Type;
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(RecordedReading));
const encodeLine = Schema.encodeSync(Schema.fromJsonString(RecordedReading));

/** A torn final append or malformed line cannot hide the complete readings before it. */
export function readUsageLimitRecordings(contents: string): RecordedUsageLimitReading[] {
  return contents.split("\n").flatMap((line) => {
    const decoded = decodeLine(line);
    return Option.isSome(decoded) ? [decoded.value] : [];
  });
}

/**
 * Extends the in-memory usage history with an append-only measurement archive.
 * Compaction leaves headroom so bursts append small lines rather than rewriting 2 MiB each time.
 * Construct once per registry; the lock also orders simultaneous provider updates.
 */
export const makeUsageLimitRecorder = Effect.fn("makeUsageLimitRecorder")(function* (input: {
  readonly filePath: string;
  readonly maxBytes?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const maxBytes = Math.min(
    input.maxBytes ?? USAGE_LIMIT_RECORDING_MAX_BYTES,
    USAGE_LIMIT_RECORDING_MAX_BYTES,
  );
  const rewrite = (contents: string) =>
    writeFileStringAtomically({ filePath: input.filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const now = yield* Clock.currentTimeMillis;
  yield* fs.makeDirectory(path.dirname(input.filePath), { recursive: true });
  // Open once instead of checking existence first so concurrent starts cannot
  // fail between `exists`, `stat`, and reading the tail.
  const { exists, size, tail } = yield* Effect.scoped(
    fs.open(input.filePath, { flag: "r" }).pipe(
      Effect.flatMap((file) =>
        Effect.gen(function* () {
          const info = yield* file.stat;
          const fileSize = Number(info.size);
          // Include the preceding byte. If it is a newline, the whole first
          // reading fits and the only thing to discard is that newline.
          const toRead = Math.min(fileSize, maxBytes + 1);
          if (toRead === 0) return { exists: true, size: fileSize, tail: "" };
          const offset = fileSize - toRead;
          yield* file.seek(BigInt(offset), "start");
          const buffer = new Uint8Array(toRead);
          let read = 0;
          while (read < toRead) {
            const chunk = yield* file.read(buffer.subarray(read));
            if (Number(chunk) === 0) break;
            read += Number(chunk);
          }
          return {
            exists: true,
            size: fileSize,
            tail: new TextDecoder().decode(buffer.subarray(0, read)),
          };
        }),
      ),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ exists: false, size: 0, tail: "" }),
      ),
    ),
  );
  let raw = tail;
  if (size > maxBytes) {
    const newline = tail.indexOf("\n");
    raw = newline === -1 ? "" : tail.slice(newline + 1);
  }
  let rows = readUsageLimitRecordings(raw)
    .filter((row) => Date.parse(row.checkedAt) >= now - MAX_AGE_MS)
    .map((row) => ({ row, text: `${encodeLine(row)}\n`, at: Date.parse(row.checkedAt) }));
  let bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(row.text), 0);
  let oldestAt = rows.reduce((oldest, row) => Math.min(oldest, row.at), Number.POSITIVE_INFINITY);
  if (exists && (size > maxBytes || rows.map((row) => row.text).join("") !== raw || raw === "")) {
    yield* rewrite(rows.map((row) => row.text).join(""));
  }
  const lastReadings = new Map<string, LastReading>();
  const weekly = new Map<string, RecordedUsageLimitReading[]>();
  const indexWeek = (row: RecordedUsageLimitReading) => {
    if (row.kind !== "weekly") return;
    const key = `${row.instanceId}:${row.windowId}`;
    const series = weekly.get(key);
    if (!series) {
      weekly.set(key, [row]);
      return;
    }
    const at = Date.parse(row.checkedAt);
    let index = series.length;
    while (index > 0 && Date.parse(series[index - 1]!.checkedAt) > at) index--;
    series.splice(index, 0, row);
  };
  for (const { row } of rows) {
    indexWeek(row);
    const key = `${row.instanceId}:${row.windowId}`;
    const reading = lastReadingOf(row);
    if (reading.at >= (lastReadings.get(key)?.at ?? 0)) lastReadings.set(key, reading);
  }
  let unfinishedAppend = false;
  const append = Effect.fn("usageLimitRecorder.append")(function* (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    limits: ServerProviderUsageLimits,
    auth?: ServerProviderAuth,
  ) {
    if (limits.unavailable) return;
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = Date.parse(limits.checkedAt);
    if (!Number.isFinite(checkedAt) || checkedAt < now - MAX_AGE_MS) return;
    // A credential change starts a separate anonymous series, including across server restarts.
    const anonymousId = seriesId(instanceId, limits, auth);
    const additions = limits.windows.flatMap((window) => {
      const row: RecordedUsageLimitReading = {
        instanceId: anonymousId,
        driver,
        windowId: window.id,
        kind: window.kind,
        checkedAt: limits.checkedAt,
        usedPercent: window.usedPercent,
        ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
        ...(window.windowDurationMins === undefined
          ? {}
          : { windowDurationMins: window.windowDurationMins }),
        ...(window.includedBudget === undefined ? {} : { includedBudget: window.includedBudget }),
        ...(window.restartedAt === undefined ? {} : { restartedAt: window.restartedAt }),
        ...(window.limited === undefined ? {} : { limited: window.limited }),
        ...(window.recentPercentPerHour === undefined
          ? {}
          : { recentPercentPerHour: window.recentPercentPerHour }),
      };
      const key = `${anonymousId}:${window.id}`;
      const reading = lastReadingOf(row);
      if (!worthRecording(lastReadings.get(key), reading)) return [];
      return [{ row, key, reading, text: `${encodeLine(row)}\n`, at: checkedAt }];
    });
    if (additions.length === 0) return;
    const incoming = additions.map((row) => row.text).join("");
    const incomingBytes = Buffer.byteLength(incoming);
    const expired = oldestAt < now - MAX_AGE_MS;
    if (expired || bytes + incomingBytes > maxBytes) {
      let kept = [...rows, ...additions]
        .filter((row) => row.at >= now - MAX_AGE_MS)
        .sort((left, right) => left.at - right.at);
      let keptBytes = kept.reduce((sum, row) => sum + Buffer.byteLength(row.text), 0);
      let start = 0;
      const target = Math.floor(maxBytes * 0.75);
      while (keptBytes > target) keptBytes -= Buffer.byteLength(kept[start++]!.text);
      kept = kept.slice(start);
      yield* rewrite(kept.map((row) => row.text).join(""));
      rows = kept;
      weekly.clear();
      for (const { row } of rows) indexWeek(row);
      bytes = keptBytes;
      oldestAt = rows.reduce((oldest, row) => Math.min(oldest, row.at), Number.POSITIVE_INFINITY);
    } else {
      // A failed append can leave half a row. Appending to that fragment would
      // also lose the next successful reading when the archive is read again.
      if (unfinishedAppend) {
        yield* rewrite(rows.map((row) => row.text).join("") + incoming);
      } else {
        unfinishedAppend = true;
        yield* fs.writeFileString(input.filePath, incoming, { flag: "a", mode: 0o600 });
      }
      rows.push(...additions);
      for (const { row } of additions) indexWeek(row);
      bytes += incomingBytes;
      oldestAt = Math.min(oldestAt, checkedAt);
    }
    unfinishedAppend = false;
    for (const row of additions) lastReadings.set(row.key, row.reading);
  });
  /** Readings saved before the plan and workspace were part of the name still count. */
  const weekSeries = (id: string, olderId: string | undefined, windowId: string) => {
    const series = weekly.get(`${id}:${windowId}`);
    const older =
      olderId === undefined || olderId === id ? undefined : weekly.get(`${olderId}:${windowId}`);
    if (!series || !older) return series ?? older;
    return [...older, ...series].sort(
      (left, right) => Date.parse(left.checkedAt) - Date.parse(right.checkedAt),
    );
  };
  function compareWeek(
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    limits: ServerProviderUsageLimits,
    auth?: ServerProviderAuth,
  ): ServerProviderUsageLimits {
    if (
      limits.unavailable ||
      limits.refreshing ||
      auth?.status === "unauthenticated" ||
      (!limits.credentialFingerprint && !(auth?.email && auth.status === "authenticated"))
    )
      return limits;
    const checked = Date.parse(limits.checkedAt);
    const target = checked - WEEK;
    const anonymousId = seriesId(instanceId, limits, auth);
    const olderId = limits.credentialFingerprint
      ? anonymous(instanceId, limits.credentialFingerprint)
      : undefined;
    let changed = false;
    const windows = limits.windows.map((window) => {
      if (
        window.kind !== "weekly" ||
        !window.resetsAt ||
        window.restartedAt ||
        (window.windowDurationMins !== undefined && window.windowDurationMins !== 10080)
      )
        return window;
      const reset = Date.parse(window.resetsAt);
      if (!(reset > checked && reset <= checked + WEEK)) return window;
      const series = weekSeries(anonymousId, olderId, window.id);
      if (!series) return window;
      // Never borrow a later reading, or interpolate across an outage, an early reset, or a resize.
      const prior = series.findLast((row) => Date.parse(row.checkedAt) <= target);
      if (!prior?.resetsAt) return window;
      const priorAt = Date.parse(prior.checkedAt);
      const priorReset = Date.parse(prior.resetsAt);
      if (
        prior.driver !== driver ||
        prior.restartedAt ||
        (prior.windowDurationMins !== undefined && prior.windowDurationMins !== 10080) ||
        !sameBudget(prior.includedBudget, window.includedBudget) ||
        target - priorAt > USAGE_LIMIT_RECORDING_HEARTBEAT_MS ||
        priorReset <= target ||
        Math.abs(reset - WEEK - priorReset) > SAME_RESET_MS ||
        periodDisturbed(series, priorReset, priorAt) ||
        periodDisturbed(series, reset, checked, {
          at: checked,
          usedPercent: window.usedPercent,
          restartedAt: window.restartedAt,
        })
      )
        return window;
      changed = true;
      return { ...window, lastWeekUsedPercent: prior.usedPercent };
    });
    return changed ? { ...limits, windows } : limits;
  }
  return {
    compareWeek,
    append: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      limits: ServerProviderUsageLimits,
      auth?: ServerProviderAuth,
    ) =>
      append(instanceId, driver, limits, auth).pipe(
        lock.withPermits(1),
        Effect.tapError(() => Effect.logWarning("usage limit recording failed")),
        Effect.ignore,
      ),
  };
});
