import { LINK_LIMITS, LinkFactsFrame } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export const LinkEndedReason = Schema.Literals([
  "local-unlinked",
  "remote-unlinked",
  "remote-ended",
  "remote-declined",
  "local-encryption-required",
  "remote-encryption-required",
  "idle-expired",
  "version-mismatch",
  "missing-credential",
]);
export type LinkEndedReason = typeof LinkEndedReason.Type;

export const OutboxEntrySchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  sentAt: Schema.String,
  queuedAt: Schema.Number,
  bytes: Schema.Number,
});
export type OutboxEntry = typeof OutboxEntrySchema.Type;

export const SeenMessageEntrySchema = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["delivered", "held", "queued"]),
});
export type SeenMessageEntry = typeof SeenMessageEntrySchema.Type;

export const PendingUnlinkEntrySchema = Schema.Struct({
  reason: Schema.optionalKey(Schema.String),
  queuedAt: Schema.Number,
});
export type PendingUnlinkEntry = typeof PendingUnlinkEntrySchema.Type;

export const LinkActivityCountersSchema = Schema.Struct({
  msgWindowTimestamps: Schema.Array(Schema.Number),
  msgDayTimestamps: Schema.Array(Schema.Number),
  fileMinTimestamps: Schema.Array(Schema.Number),
  fileDayTimestamps: Schema.Array(Schema.Number),
});
export type LinkActivityCounters = typeof LinkActivityCountersSchema.Type;

/** L5: messages held for the owner's review and per-link counters orchestration keeps (§6.7). */
export const LinkInboxSchema = Schema.Struct({
  held: Schema.Array(
    Schema.Struct({ heldId: Schema.String, text: Schema.String, receivedAt: Schema.String }),
  ),
  nextMessage: Schema.Number,
  /** The peer message `nextMessage` was last given to, so one resent after a crash keeps it. */
  delivering: Schema.optionalKey(Schema.String),
  factsRev: Schema.Number,
});
export type LinkInbox = typeof LinkInboxSchema.Type;

export const StoredRemoteLinkSchema = Schema.Struct({
  linkId: Schema.String,
  role: Schema.Literals(["dialer", "host"]),
  origin: Schema.optionalKey(Schema.String),
  state: Schema.Literals(["pending", "active", "unlinking", "ended"]),
  matchCode: Schema.optionalKey(Schema.String),
  endedReason: Schema.optionalKey(LinkEndedReason),
  endedAt: Schema.optionalKey(Schema.Number),
  createdAt: Schema.Number,
  lastSeenAt: Schema.Number,
  offlineSince: Schema.optionalKey(Schema.Number),
  peerCaps: Schema.Array(Schema.String),
  peerFacts: Schema.optionalKey(LinkFactsFrame),
  localFacts: Schema.optionalKey(LinkFactsFrame),
  outbox: Schema.Array(OutboxEntrySchema),
  pendingUnlink: Schema.optionalKey(PendingUnlinkEntrySchema),
  seenMessageIds: Schema.Array(SeenMessageEntrySchema),
  counters: LinkActivityCountersSchema,
  inbox: Schema.optionalKey(LinkInboxSchema),
});
export type StoredRemoteLink = typeof StoredRemoteLinkSchema.Type;

const LinkRemoteFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  links: Schema.Record(Schema.String, StoredRemoteLinkSchema),
});
type LinkRemoteFile = typeof LinkRemoteFileSchema.Type;

const decodeLinkRemoteFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LinkRemoteFileSchema),
);
const encodeLinkRemoteFile = Schema.encodeEffect(Schema.fromJsonString(LinkRemoteFileSchema));

export class LinkRemoteStoreError extends Schema.TaggedError<LinkRemoteStoreError>()(
  "LinkRemoteStoreError",
  {
    reason: Schema.Literals(["tampered", "corrupt", "io"]),
    message: Schema.String,
  },
) {}

export const emptyLinkCounters = (): LinkActivityCounters => ({
  msgWindowTimestamps: [],
  msgDayTimestamps: [],
  fileMinTimestamps: [],
  fileDayTimestamps: [],
});

/** Key name in `ServerSecretStore` for a dialer's link credential (§6.1, §6.7). */
export const linkCredentialSecretName = (linkId: string) => `link-${linkId}`;

/** Prunes outbox entries older than 7 days (`LINK_LIMITS.outboxMaxAgeMs`). */
export const pruneExpiredOutbox = (
  outbox: ReadonlyArray<OutboxEntry>,
  nowMs: number,
): {
  readonly outbox: ReadonlyArray<OutboxEntry>;
  readonly expiredDropped: number;
} => {
  const cutoff = nowMs - LINK_LIMITS.outboxMaxAgeMs;
  const kept = outbox.filter((entry) => entry.queuedAt >= cutoff);
  return {
    outbox: kept,
    expiredDropped: outbox.length - kept.length,
  };
};

/**
 * Enqueues an outgoing message into the bounded outbox (§6.8, §10):
 * - drops entries older than 7 days first
 * - drops oldest entries to keep count <= 50 and total bytes <= 1 MiB
 */
export const enqueueOutboxEntry = (
  outbox: ReadonlyArray<OutboxEntry>,
  entry: OutboxEntry,
  nowMs: number,
): {
  readonly outbox: ReadonlyArray<OutboxEntry>;
  readonly expiredDropped: number;
  readonly overflowDropped: number;
} => {
  const pruned = pruneExpiredOutbox(outbox, nowMs);
  const next = [...pruned.outbox, entry];
  let totalBytes = next.reduce((sum, item) => sum + item.bytes, 0);
  let overflowDropped = 0;

  while (
    next.length > LINK_LIMITS.outboxMessages ||
    (next.length > 1 && totalBytes > LINK_LIMITS.outboxBytes)
  ) {
    const removed = next.shift()!;
    totalBytes -= removed.bytes;
    overflowDropped += 1;
  }

  return {
    outbox: next,
    expiredDropped: pruned.expiredDropped,
    overflowDropped,
  };
};

/** Appends a seen message id, retaining the latest `LINK_LIMITS.messageDedupeIds` (1,000). */
export const appendSeenMessageId = (
  seen: ReadonlyArray<SeenMessageEntry>,
  entry: SeenMessageEntry,
): ReadonlyArray<SeenMessageEntry> => {
  if (seen.some((existing) => existing.id === entry.id)) return seen;
  const next = [...seen, entry];
  return next.length > LINK_LIMITS.messageDedupeIds
    ? next.slice(next.length - LINK_LIMITS.messageDedupeIds)
    : next;
};

/** Compact an ended link record so seenMessageIds, facts, inbox, outbox, and counters do not linger (L4). */
export const compactEndedLink = (
  existing: StoredRemoteLink,
  reason: LinkEndedReason,
  endedAtMs: number,
): StoredRemoteLink => {
  const {
    pendingUnlink: _dropUnlink,
    peerFacts: _dropPeerFacts,
    localFacts: _dropLocalFacts,
    inbox: _dropInbox,
    matchCode: _dropMatchCode,
    offlineSince: _dropOffline,
    ...rest
  } = existing;
  return {
    ...rest,
    state: "ended" as const,
    endedReason: reason,
    endedAt: existing.endedAt ?? endedAtMs,
    outbox: [],
    seenMessageIds: [],
    counters: emptyLinkCounters(),
  };
};

/** Default retention for compacted ended-link tombstones before pruning from `link-remote.json` (L4). */
export const ENDED_LINK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface LinkRemoteStore {
  readonly getLink: (
    linkId: string,
  ) => Effect.Effect<StoredRemoteLink | undefined, LinkRemoteStoreError>;
  readonly listLinks: Effect.Effect<ReadonlyArray<StoredRemoteLink>, LinkRemoteStoreError>;
  readonly putLink: (link: StoredRemoteLink) => Effect.Effect<void, LinkRemoteStoreError>;
  readonly updateLink: (
    linkId: string,
    update: (current: StoredRemoteLink) => StoredRemoteLink,
  ) => Effect.Effect<StoredRemoteLink | undefined, LinkRemoteStoreError>;
  /** Updates activity counters in memory; flushed every 60 s and on shutdown, not per op (§6.7). */
  readonly updateCountersOnly: (
    linkId: string,
    update: (current: StoredRemoteLink) => StoredRemoteLink,
  ) => Effect.Effect<StoredRemoteLink | undefined, LinkRemoteStoreError>;
  /** Atomically inspects and updates counters under the store mutex without immediate disk flush (H1). */
  readonly modifyCountersOnly: <A>(
    linkId: string,
    modify: (current: StoredRemoteLink) => readonly [StoredRemoteLink, A],
  ) => Effect.Effect<A | undefined, LinkRemoteStoreError>;
  /** Prunes ended links older than `endedLinkRetentionMs` and flushes if any were removed (L4). */
  readonly pruneEndedLinks: (nowMs: number) => Effect.Effect<number, LinkRemoteStoreError>;
  readonly flush: Effect.Effect<void, LinkRemoteStoreError>;
  readonly isHealthy: Effect.Effect<boolean>;
}

export interface MakeLinkRemoteStoreOptions {
  readonly stateDir: string;
  readonly counterFlushIntervalMs?: number;
  readonly endedLinkRetentionMs?: number;
  readonly onTamper?: Effect.Effect<void>;
}

const DEFAULT_COUNTER_FLUSH_MS = 60_000;

/**
 * Manages `<stateDir>/link-remote.json` (§6.7):
 * - mode `0600`, atomic temp-file write + chmod + rename
 * - file stamp check (`size:mtime:ino`) with tamper lock-down
 * - a write the disk refuses fails that one change; the links stay up
 * - durable structural writes flush immediately; counter-only writes flush every 60 s and on shutdown
 * - prunes expired ended-link tombstones so `link-remote.json` stays bounded
 */
export const makeLinkRemoteStore = (
  options: MakeLinkRemoteStoreOptions,
): Effect.Effect<
  LinkRemoteStore,
  LinkRemoteStoreError,
  Scope.Scope | FileSystem.FileSystem | Path.Path | Crypto.Crypto
> =>
  Effect.gen(function* () {
    const storeScope = yield* Scope.Scope;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Crypto.Crypto;
    const mutex = yield* Semaphore.make(1);
    const file = path.join(options.stateDir, "link-remote.json");
    const flushIntervalMs = options.counterFlushIntervalMs ?? DEFAULT_COUNTER_FLUSH_MS;
    const endedLinkRetentionMs = options.endedLinkRetentionMs ?? ENDED_LINK_RETENTION_MS;

    yield* fs.makeDirectory(options.stateDir, { recursive: true }).pipe(
      Effect.mapError(
        () =>
          new LinkRemoteStoreError({
            reason: "io",
            message:
              "The link could not be saved. Check that the disk is not full, then try again.",
          }),
      ),
    );

    const readStamp = fs
      .stat(file)
      .pipe(
        Effect.map(
          (info) =>
            `${info.size}:${Option.getOrNull(info.mtime)?.getTime()}:${Option.getOrNull(info.ino)}`,
        ),
      );

    /** The file's stamp now, null when it is gone; fails when the disk would not say. */
    const currentStamp = readStamp.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

    let healthy = true;
    let lockDownTriggered = false;
    let saving = false;
    let countersDirty = false;
    let lastSaved = "";
    let data: LinkRemoteFile = { version: 1, links: {} };

    const pruneEndedUnlocked = (nowMs: number): number => {
      if (endedLinkRetentionMs < 0) return 0;
      let removed = 0;
      const nextLinks: Record<string, StoredRemoteLink> = {};
      for (const [id, link] of Object.entries(data.links)) {
        if (link.state === "ended") {
          const endedAt = link.endedAt ?? link.lastSeenAt;
          if (nowMs - endedAt >= endedLinkRetentionMs) {
            removed += 1;
            continue;
          }
        }
        nextLinks[id] = link;
      }
      if (removed > 0) {
        data = { version: 1, links: nextLinks };
        countersDirty = true;
      }
      return removed;
    };

    // Not knowing counts as there: reading it then fails, and nothing overwrites the saved links.
    const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true));
    let policyStamp: string | null = null;
    if (exists) {
      const loaded = yield* Effect.gen(function* () {
        const stamp = yield* readStamp;
        const parsed = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeLinkRemoteFile));
        return { stamp, parsed };
      }).pipe(
        // A disk or a file limit busy for a moment must not end every link until the next restart.
        Effect.retry({
          times: 4,
          schedule: Schedule.exponential("50 millis"),
          while: (error) => error._tag === "PlatformError" && error.reason._tag !== "NotFound",
        }),
        Effect.option,
      );
      if (Option.isSome(loaded)) {
        data = loaded.value.parsed;
        policyStamp = loaded.value.stamp;
        const nowMs = yield* Clock.currentTimeMillis;
        pruneEndedUnlocked(nowMs);
      } else {
        healthy = false;
      }
    }

    const triggerLockDown = Effect.gen(function* () {
      healthy = false;
      if (lockDownTriggered || !options.onTamper) return;
      lockDownTriggered = true;
      // Fork outside the mutex / uninterruptible region so onTamper never deadlocks or self-interrupts (M2).
      yield* options.onTamper.pipe(
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(storeScope),
      );
    });

    const requireHealthy = Effect.gen(function* () {
      if (!healthy) {
        return yield* Effect.fail(
          new LinkRemoteStoreError({
            reason: "tampered",
            message:
              "The saved links of this computer were changed or damaged, so none is used. Restart SSHCode there. If that does not help, remove link-remote.json from its data folder and make the links again.",
          }),
        );
      }
      if (!saving) {
        const current = yield* currentStamp.pipe(
          Effect.mapError(
            () =>
              new LinkRemoteStoreError({
                reason: "io",
                message: "The saved links could not be read. Try again.",
              }),
          ),
        );
        if (current !== policyStamp) {
          yield* triggerLockDown;
          return yield* Effect.fail(
            new LinkRemoteStoreError({
              reason: "tampered",
              message:
                "Something outside SSHCode changed the saved links, so none is used. Restart SSHCode there.",
            }),
          );
        }
      }
    });

    /**
     * A write the disk refused (full, read-only, too many open files) left the file as it was, so
     * the links go on and the next write tries again. A file that is no longer the one this
     * store wrote locks down.
     */
    const lockDownIfReplaced = Effect.gen(function* () {
      const current = yield* currentStamp.pipe(Effect.option);
      if (Option.isSome(current) && current.value !== policyStamp) yield* triggerLockDown;
    });

    const saveUnlocked = Effect.gen(function* () {
      yield* requireHealthy;
      const encoded = yield* encodeLinkRemoteFile(data).pipe(
        Effect.mapError(
          () =>
            new LinkRemoteStoreError({
              reason: "corrupt",
              message:
                "The link could not be saved. Check that the disk is not full, then try again.",
            }),
        ),
      );
      if (encoded === lastSaved && policyStamp !== null) {
        countersDirty = false;
        return;
      }
      saving = true;
      let renamed = false;
      const suffix = yield* crypto.randomUUIDv4().pipe(
        Effect.mapError(
          () =>
            new LinkRemoteStoreError({
              reason: "io",
              message:
                "The link could not be saved. Check that the disk is not full, then try again.",
            }),
        ),
      );
      const temporary = `${file}.${suffix}.tmp`;
      yield* Effect.gen(function* () {
        yield* fs.writeFileString(temporary, encoded, { mode: 0o600 });
        yield* fs.chmod(temporary, 0o600);
        yield* fs.rename(temporary, file);
        renamed = true;
        policyStamp = yield* readStamp;
        lastSaved = encoded;
        countersDirty = false;
      }).pipe(
        Effect.mapError(
          () =>
            new LinkRemoteStoreError({
              reason: "io",
              message:
                "The link could not be saved. Check that the disk is not full, then try again.",
            }),
        ),
        Effect.onError(() =>
          fs
            .remove(temporary, { force: true })
            .pipe(Effect.ignore, Effect.andThen(renamed ? triggerLockDown : lockDownIfReplaced)),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            saving = false;
          }),
        ),
      );
    }).pipe(Effect.uninterruptible);

    const flushCountersIfDirty = mutex.withPermit(
      Effect.gen(function* () {
        if (!healthy) return;
        const nowMs = yield* Clock.currentTimeMillis;
        pruneEndedUnlocked(nowMs);
        if (!countersDirty) return;
        yield* saveUnlocked;
      }),
    );

    if (flushIntervalMs > 0) {
      yield* flushCountersIfDirty.pipe(
        Effect.catchCause(() => Effect.void),
        Effect.repeat(Schedule.spaced(Duration.millis(flushIntervalMs))),
        Effect.forkScoped,
      );
    }

    yield* Effect.addFinalizer(() =>
      flushCountersIfDirty.pipe(Effect.catchCause(() => Effect.void)),
    );

    const getLink: LinkRemoteStore["getLink"] = (linkId) =>
      mutex.withPermit(
        Effect.gen(function* () {
          yield* requireHealthy;
          return data.links[linkId];
        }),
      );

    const listLinks: LinkRemoteStore["listLinks"] = mutex.withPermit(
      Effect.gen(function* () {
        yield* requireHealthy;
        return Object.values(data.links);
      }),
    );

    /**
     * Saves `next` as the link's record. A refused write changes nothing, so its caller can say so
     * and try again; only a link that ends stays ended here, and the next write records it.
     */
    const saveLinkUnlocked = (next: StoredRemoteLink) =>
      Effect.suspend(() => {
        const before = data;
        data = { version: 1, links: { ...before.links, [next.linkId]: next } };
        return saveUnlocked.pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (next.state === "ended" || next.state === "unlinking") countersDirty = true;
              else data = before;
            }),
          ),
        );
      });

    const putLink: LinkRemoteStore["putLink"] = (link) =>
      mutex.withPermit(requireHealthy.pipe(Effect.andThen(saveLinkUnlocked(link))));

    const updateLink: LinkRemoteStore["updateLink"] = (linkId, update) =>
      mutex.withPermit(
        Effect.gen(function* () {
          yield* requireHealthy;
          const current = data.links[linkId];
          if (!current) return undefined;
          const next = update(current);
          yield* saveLinkUnlocked(next);
          return next;
        }),
      );

    const updateCountersOnly: LinkRemoteStore["updateCountersOnly"] = (linkId, update) =>
      mutex.withPermit(
        Effect.gen(function* () {
          yield* requireHealthy;
          const current = data.links[linkId];
          if (!current) return undefined;
          const next = update(current);
          data = {
            version: 1,
            links: { ...data.links, [linkId]: next },
          };
          countersDirty = true;
          return next;
        }),
      );

    const modifyCountersOnly: LinkRemoteStore["modifyCountersOnly"] = (linkId, modify) =>
      mutex.withPermit(
        Effect.gen(function* () {
          yield* requireHealthy;
          const current = data.links[linkId];
          if (!current) return undefined;
          const [next, result] = modify(current);
          if (next !== current) {
            data = {
              version: 1,
              links: { ...data.links, [linkId]: next },
            };
            countersDirty = true;
          }
          return result;
        }),
      );

    const pruneEndedLinks: LinkRemoteStore["pruneEndedLinks"] = (nowMs) =>
      mutex.withPermit(
        Effect.gen(function* () {
          yield* requireHealthy;
          const removed = pruneEndedUnlocked(nowMs);
          if (removed > 0) {
            yield* saveUnlocked;
          }
          return removed;
        }),
      );

    const flush: LinkRemoteStore["flush"] = mutex.withPermit(saveUnlocked);

    return {
      getLink,
      listLinks,
      putLink,
      updateLink,
      updateCountersOnly,
      modifyCountersOnly,
      pruneEndedLinks,
      flush,
      isHealthy: Effect.sync(() => healthy),
    };
  });
